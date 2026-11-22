/**
 * Agent discovery and configuration.
 *
 * Loads agent definitions (markdown files with YAML frontmatter) from three
 * places: the user's agent dir (`<agentDir>/agents`), the nearest project
 * `.pi/agents`, and this package's own bundled `agents/` directory (tagged
 * `source: "package"`). Package agents have the lowest precedence, so a
 * same-named user or project agent overrides the bundled one.
 *
 * Ported from foreman-pi's `lib/agents.ts`; the i18n layer is gone (v0.1 is
 * English-only), and an invalid `tier`/`thinking` value is recorded in `notes`
 * instead of aborting discovery.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export const MODEL_TIERS = ["strong", "mid", "cheap"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(v: unknown): v is ThinkingLevel {
	return typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
}
export function isModelTier(v: unknown): v is ModelTier {
	return typeof v === "string" && (MODEL_TIERS as readonly string[]).includes(v);
}

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	/** Named model tier; resolved to a model by lib/model-policy.ts (no ids ship). */
	tier?: ModelTier;
	thinking?: ThinkingLevel;
	/** Notes about ignored/invalid frontmatter (e.g. an unknown thinking level). */
	notes?: string[];
	systemPrompt: string;
	source: "user" | "project" | "package";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

export interface DiscoverAgentsOptions {
	/**
	 * Override the package's bundled agents directory. Defaults to
	 * `<PACKAGE_ROOT>/agents`; tests point it at a fixture so they do not depend
	 * on the shipped roster.
	 */
	packageAgentsDir?: string;
}

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	tier?: unknown;
	thinking?: unknown;
};

/**
 * Normalize a frontmatter `tools` value to a list of tool names.
 *
 * Both spellings are valid YAML and both are in use:
 *
 *     tools: read, bash        # string
 *     tools: [read, bash]      # array
 *
 * so accept either. Anything else (a number, a map, a nested list) yields no
 * tools rather than throwing: this runs inside agent discovery, where a single
 * bad file must not take down every other agent in the same directory.
 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function loadAgentsFromDir(dir: string, source: "user" | "project" | "package"): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!fs.existsSync(dir)) {
		return agents;
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);

		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
			continue;
		}

		const notes: string[] = [];
		let tier: ModelTier | undefined;
		if (frontmatter.tier !== undefined) {
			if (isModelTier(frontmatter.tier)) tier = frontmatter.tier;
			else notes.push(`ignored invalid tier ${JSON.stringify(frontmatter.tier)} (expected ${MODEL_TIERS.join("|")})`);
		}
		let thinking: ThinkingLevel | undefined;
		if (frontmatter.thinking !== undefined) {
			if (isThinkingLevel(frontmatter.thinking)) thinking = frontmatter.thinking;
			else notes.push(`ignored invalid thinking ${JSON.stringify(frontmatter.thinking)} (expected ${THINKING_LEVELS.join("|")})`);
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			tier,
			thinking,
			notes: notes.length > 0 ? notes : undefined,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/** Absolute path of the pi-setup package root (parent of lib/). */
export const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");

/** The package's own bundled agents, shipped at the package root. */
export const PACKAGE_AGENTS_DIR = path.join(PACKAGE_ROOT, "agents");

/** Shared worker rules appended to every worker's system prompt. */
export const WORKER_COMMON_PATH = path.join(PACKAGE_ROOT, "references", "worker-common.md");

/**
 * Compose a worker's system prompt: the agent body followed by the shared
 * `references/worker-common.md` (discipline, report contract, language rule).
 * `{{PACKAGE_ROOT}}` is substituted in both parts.
 */
export function composeWorkerPrompt(agent: Pick<AgentConfig, "systemPrompt">): string {
	let common = "";
	try {
		common = fs.readFileSync(WORKER_COMMON_PATH, "utf-8");
	} catch {
		// Missing shared file: fall back to the bare agent body rather than failing the spawn.
	}
	const body = agent.systemPrompt.trim();
	const joined = [body, common.trim()].filter(Boolean).join("\n\n");
	return joined.split("{{PACKAGE_ROOT}}").join(PACKAGE_ROOT) + "\n";
}

export function discoverAgents(
	cwd: string,
	scope: AgentScope,
	options: DiscoverAgentsOptions = {},
): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	const packageAgentsDir = options.packageAgentsDir ?? PACKAGE_AGENTS_DIR;

	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");
	// Package agents load regardless of scope: they're not "user" config nor
	// "project" config, they're the agents this package ships with.
	const packageAgents = loadAgentsFromDir(packageAgentsDir, "package");

	const agentMap = new Map<string, AgentConfig>();

	// Lowest precedence first, so a same-named user/project agent overrides
	// the bundled one rather than the reverse.
	for (const agent of packageAgents) agentMap.set(agent.name, agent);

	if (scope === "both") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	} else {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
