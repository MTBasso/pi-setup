/**
 * Subagent tools: `subagent` (async spawn), `subagent_message` (steer or
 * resume) and `subagents_list`.
 *
 * Ported from pi-interactive-subagents' `subagents/index.ts`, with the surface
 * layer swapped for `./herdr.ts` (the donor drove tmux). Each subagent runs in
 * its own herdr pane as a full `pi` process; the tool returns immediately and
 * the result arrives later as a steered message, so the caller never polls.
 *
 * What the port keeps:
 * - the loadout snapshot (`applySandboxToParts`): `--no-extensions` +
 *   `--tools <allowlist>` + one `-e` per tool-backing extension, plus
 *   `--system-prompt`/`--append-system-prompt` and `--model`;
 * - the name → session registry under `artifacts/<session-id>/`, so
 *   `subagent_message({ name })` steers a running child and resumes a finished
 *   one by the same handle;
 * - spawn-depth restriction via `subagent_agents` (enforced in the child with
 *   `PI_SUBAGENT_ALLOWED`).
 *
 * What the port drops, and why:
 * - the `cli === "claude"` branch and its `plugin/` Stop hook: herdr + pi only;
 * - `activity.ts` wiring: herdr knows a pane's agent state, so there is no
 *   activity file to scrape (`PI_SUBAGENT_ACTIVITY_FILE` is gone);
 * - `tools/safe-bash.ts`: bash-guard is the guardrail now, back-loaded into the
 *   child with `PI_SUBAGENT_DEPTH`;
 * - the tmux layout rebalancing and the `/subagent` slash command (the workflow
 *   spawns through the tool; this package adds no spawn command).
 *
 * What the port adds:
 * - `PI_SUBAGENT_DEPTH=<parent + 1>` on spawn and resume, because pi-setup's
 *   bash-guard branches on it (interactive prompt in the main session,
 *   hard-block floor inside a child);
 * - agent discovery through `lib/agents.ts` and model/thinking resolution
 *   through `lib/model-policy.ts`, so no model id lives in an agent file.
 *
 * Agents default to `auto-exit` (a child shuts its own session down when its
 * agent loop ends). The donor defaulted the other way because its children were
 * user-driven panes; these are ambient workers whose result must come back to
 * the parent. `auto-exit: false` in an agent's frontmatter restores the
 * donor's interactive behaviour.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, keyHint, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { taskTitleOf } from "./card.ts";
import { composeWorkerPrompt, discoverAgents, type AgentConfig } from "../../lib/agents.ts";
import { resolveModel } from "../../lib/model-policy.ts";
import {
	closeSurface,
	createSurface,
	isMuxAvailable,
	muxSetupHint,
	pollForExit,
	sendCommand,
	sendLongCommand,
	shellEscape,
} from "./herdr.ts";
import { readAdoptable, removeLive, writeLive } from "./live.ts";
import {
	mergeProbedState,
	paneStateToStatus,
	readLastTool,
	readPaneStates,
	renderStatus,
	type StatusEntry,
	type SubagentState,
} from "./status.ts";
import {
	countSessionEntryLines,
	findLastAssistantMessage,
	getNewEntries,
	getSessionId,
	readNameRegistry,
	readSubagentLoadout,
	registerName,
	resolveNameInRegistry,
	seedSubagentSessionFile,
	summarizeSessionStats,
	writeSubagentLoadout,
	type SessionStats,
	type SubagentLoadout,
} from "./session.ts";

/** Absolute path to `extensions/subagents`. */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * The child-side extension (`child.ts`): `ask_question`, the identity widget and
 * the `agent_end` auto-exit rules. Every spawned and resumed child is launched
 * with `-e <this>`, because `--no-extensions` would otherwise drop it.
 */
const CHILD_EXTENSION_PATH = join(SUBAGENTS_DIR, "child.ts");

// Survive /reload: clear timers and abort poll loops from the previous module
// load. /reload re-imports this file, giving fresh module-level state, but
// closures from the old module keep running.
//
// These symbol keys are a contract with `child.ts` (which reads the running
// children count) — keep the `pi-subagents/...` names the donor used.
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

{
	const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
	if (prevInterval) {
		clearInterval(prevInterval);
		(globalThis as any)[WIDGET_INTERVAL_KEY] = null;
	}
	const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
	if (prevAbort) prevAbort.abort();
	(globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

function getModuleAbortSignal(): AbortSignal {
	return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

// ── Tool parameters ──

const SubagentParams = Type.Object({
	agent: Type.String({
		description:
			"Which agent to spawn. This loads the agent's fixed profile — its tool loadout, tier and " +
			"system prompt. Must be one of the agents `subagents_list` shows.",
	}),
	task: Type.String({ description: "Task/prompt for the sub-agent" }),
	title: Type.Optional(
		Type.String({
			description:
				"Short human title for the pane's status card, a few words about what this subagent is for " +
				"(e.g. the ticket's title: \"Add the login form\"). Derived from the task when omitted.",
		}),
	),
	name: Type.Optional(
		Type.String({
			description:
				"Optional cosmetic label for the subagent's pane and widget row. Defaults to the agent name. " +
				"Has no effect on which agent runs — use `agent` for that.",
		}),
	),
	model: Type.Optional(Type.String({ description: "Model override (overrides the resolved agent model)" })),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, skills and extensions.",
		}),
	),
});

type SubagentParamsType = Static<typeof SubagentParams>;

// ── Agent discovery ──

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

/**
 * Frontmatter fields the roster uses that `lib/agents.ts` does not model, read
 * from the same file it discovered. All optional; every default matches the
 * ambient-worker behaviour described in the file header.
 */
interface AgentExtras {
	/** Agents this subagent may itself spawn (grants the spawning toolset). */
	subagentAgents?: string[];
	/** Whether the child shuts its session down when its agent loop ends. */
	autoExit: boolean;
	/** How the identity text reaches the child: appended (default) or replacing. */
	systemPromptMode?: "append" | "replace";
	/** Comma-separated skills to invoke as `/skill:<name>` prompts in the child. */
	skills?: string;
	sessionMode: SubagentSessionMode;
	/** Default working directory for this agent, relative to the agent dir or absolute. */
	cwd?: string;
}

interface SubagentAgent extends AgentConfig, AgentExtras {}

function parseOptionalBoolean(value: unknown): boolean | undefined {
	if (value === true || value === "true") return true;
	if (value === false || value === "false") return false;
	return undefined;
}

function parseCommaList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const list = raw
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
	return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: unknown): SubagentSessionMode | undefined {
	return value === "standalone" || value === "lineage-only" || value === "fork" ? value : undefined;
}

/** Read the agent's non-roster frontmatter, tolerating a file that moved or broke. */
function readAgentExtras(filePath: string): AgentExtras {
	const extras: AgentExtras = { autoExit: true, sessionMode: "standalone" };
	let content: string;
	try {
		content = readFileSync(filePath, "utf8");
	} catch {
		return extras;
	}

	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(content);

	const spawnable = parseCommaList(frontmatter.subagent_agents);
	if (spawnable) extras.subagentAgents = spawnable;

	const autoExit = parseOptionalBoolean(frontmatter["auto-exit"]);
	if (autoExit !== undefined) extras.autoExit = autoExit;

	const promptMode = frontmatter["system-prompt"];
	if (promptMode === "append" || promptMode === "replace") extras.systemPromptMode = promptMode;

	const skills = frontmatter.skill ?? frontmatter.skills;
	if (typeof skills === "string" && skills.trim()) extras.skills = skills;

	const sessionMode = parseSessionMode(frontmatter["session-mode"]);
	if (sessionMode) extras.sessionMode = sessionMode;

	const cwd = frontmatter.cwd;
	if (typeof cwd === "string" && cwd.trim()) extras.cwd = cwd.trim();

	return extras;
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
	const raw = process.env.PI_SUBAGENT_ALLOWED;
	if (!raw) return null;
	const list = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return list.length > 0 ? new Set(list) : null;
})();

/**
 * Every agent this session may spawn: package roster, user agents and the
 * nearest project `.pi/agents`, filtered by PI_SUBAGENT_ALLOWED when set.
 */
function listAgents(cwd: string): SubagentAgent[] {
	const { agents } = discoverAgents(cwd, "both");
	const all = agents.map((agent) => ({ ...agent, ...readAgentExtras(agent.filePath) }));
	return SUBAGENT_ALLOWLIST ? all.filter((agent) => SUBAGENT_ALLOWLIST.has(agent.name)) : all;
}

function findAgent(name: string, cwd: string): SubagentAgent | null {
	return listAgents(cwd).find((agent) => agent.name === name) ?? null;
}

// ── Paths ──

function resolveSubagentPaths(
	params: SubagentParamsType,
	agentDefs: AgentExtras | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
	const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
	const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
	const cwdBase = cwdIsFromAgent ? getAgentDir() : process.cwd();
	const effectiveCwd = rawCwd ? (rawCwd.startsWith("/") ? rawCwd : join(cwdBase, rawCwd)) : null;
	const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
	const effectiveAgentDir =
		localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentDir();
	return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
	const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	const sessionDir = join(agentDir, "sessions", safePath);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

/**
 * Internal artifact directory for the current session: task files, system
 * prompts, launch scripts and the name registry.
 *
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
	return join(sessionDir, "artifacts", sessionId);
}

// ── Sandbox loadout ──

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
const SPAWNING_TOOLS = ["subagent", "subagent_message", "subagents_list"] as const;

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Tools the child-side extension adds to every child (`child.ts`). */
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

// ── Runtime tool-extension registration ──
// A project-local extension that bundles a tool for subagents registers its
// name → extension-file path here, so a child can be launched with
// `--no-extensions` + an explicit `-e <path>` for it.
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
	if (BUILTIN_TOOLS.has(name)) {
		throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
	}
	if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
		throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
	}
	const existing = EXTRA_TOOL_EXTENSIONS.get(name);
	if (existing === extensionPath) return; // idempotent / reload-safe
	if (existing !== undefined) {
		throw new Error(
			`Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
		);
	}
	EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// through a separate module instance can reach this shared map.
(globalThis as any).__pi_setup_subagents = { registerToolExtension };

/**
 * Map a custom (non-built-in) tool name to the pi-extension file that registers
 * it, for the child's `-e` whitelist after `--no-extensions` disables global
 * discovery. Built-in tools need nothing; an unknown name is simply not
 * granted.
 */
function getToolExtensionPath(tool: string): string | undefined {
	if (BUILTIN_TOOLS.has(tool)) return undefined;
	// The spawning tools are registered by THIS extension.
	if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
		return fileURLToPath(import.meta.url);
	}
	const registered = EXTRA_TOOL_EXTENSIONS.get(tool);
	if (registered) return registered;
	// Convention: `<agentDir>/extensions/<tool>/index.ts`.
	const conventional = join(getAgentDir(), "extensions", tool, "index.ts");
	return existsSync(conventional) ? conventional : undefined;
}

/**
 * Build the child `--tools` allowlist.
 *
 * pi applies `--tools` to built-in, extension and custom tools, so an agent
 * that restricts itself to e.g. `read,bash` would otherwise hide the child
 * control tools `child.ts` registers — leaving a child that cannot ask a
 * question. Those are always added back.
 */
function buildSubagentToolAllowlist(
	effectiveTools?: string,
	opts?: { grantSpawning?: boolean },
): string | null {
	const requested = (effectiveTools ?? "")
		.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);

	const grantSpawning = opts?.grantSpawning ?? false;

	// No explicit tool restriction and no spawning grant → don't pass --tools at
	// all (the child keeps its default toolset).
	if (requested.length === 0 && !grantSpawning) return null;

	const allow = new Set(requested);
	if (grantSpawning) {
		for (const tool of SPAWNING_TOOLS) allow.add(tool);
	}
	for (const tool of SUBAGENT_CONTROL_TOOLS) {
		allow.add(tool);
	}

	return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. Env vars (PI_SUBAGENT_AGENT /
 * PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR) and cwd are the caller's
 * responsibility since they differ slightly between launch and resume.
 */
function applySandboxToParts(
	parts: string[],
	loadout: SubagentLoadout,
	opts: { artifactDir: string; name: string },
): void {
	if (loadout.model) {
		const model = loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model;
		parts.push("--model", shellEscape(model));
	}

	if (loadout.identity) {
		const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
		const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const spSafeName = opts.name
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, "")
			.replace(/\s+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "");
		const spPath = join(
			opts.artifactDir,
			`context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`,
		);
		mkdirSync(dirname(spPath), { recursive: true });
		writeFileSync(spPath, loadout.identity, "utf8");
		parts.push(flag, shellEscape(spPath));
	}

	// Default-deny: disable global extension discovery and re-enable only the
	// extensions backing the whitelisted tools. A null allowlist means the spawn
	// was intentionally unrestricted (e.g. a fork clone) and is replayed as-is.
	if (loadout.toolAllowlist) {
		parts.push("--no-extensions");
		parts.push("--tools", shellEscape(loadout.toolAllowlist));

		const extPaths = new Set<string>();
		for (const tool of loadout.toolAllowlist.split(",")) {
			const extPath = getToolExtensionPath(tool);
			if (extPath && existsSync(extPath)) extPaths.add(extPath);
		}
		for (const extPath of extPaths) {
			parts.push("-e", shellEscape(extPath));
		}

		// Look: --no-extensions also drops the user's UI extension, so a child
		// would render with stock styling. Re-load it when installed.
		const lumen = lumenExtensionPath();
		if (lumen) parts.push("-e", shellEscape(lumen));
	}
}

/** The pi-lumen UI extension (the main session's look), when installed. */
function lumenExtensionPath(): string | undefined {
	const candidates = [
		join(getAgentDir(), "git/github.com/MTBasso/pi-lumen/index.ts"),
		join(getAgentDir(), "npm/node_modules/pi-lumen/index.ts"),
	];
	return candidates.find((p) => existsSync(p));
}

/**
 * Build the positional prompt args for a child launch.
 *
 * In artifact-backed launches (standalone, lineage-only), pi's
 * buildInitialMessage() concatenates @file content with messages[0] into one
 * initial prompt, which breaks `/skill:` expansion because the message no
 * longer starts with `/skill:`. Only messages[1..] arrive as separate prompts,
 * so an empty first positional message keeps skill prompts standalone.
 */
function buildPiPromptArgs(params: {
	effectiveSkills?: string;
	taskDelivery: "direct" | "artifact";
	taskArg: string;
}): string[] {
	const skillPrompts = (params.effectiveSkills ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)
		.map((skill) => `/skill:${skill}`);

	const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

	return [...(needsSeparator ? [""] : []), ...skillPrompts, params.taskArg];
}

/**
 * A worker launched into a blank session (no `inheritsConversationContext`)
 * starts with zero history: it only knows what `fullTask` tells it. If the
 * parent session has observational-memory output sitting under
 * `.memory/<sessionId>/` (INDEX.md and/or JOURNEY.md), point the worker at it
 * by absolute path — it has `read`/`grep`/`ls` either way, this just tells it
 * the directory is there and worth checking before starting. Returns "" when
 * neither file exists (observational-memory inactive, or nothing observed yet)
 * so blank-session tasks are unchanged in that case.
 */
function memoryContextPointer(cwd: string, sessionId: string): string {
	const memRoot = join(cwd, ".memory", sessionId);
	const hasIndex = existsSync(join(memRoot, "INDEX.md"));
	const hasJourney = existsSync(join(memRoot, "JOURNEY.md"));
	if (!hasIndex && !hasJourney) return "";
	const files = [hasJourney && "JOURNEY.md", hasIndex && "INDEX.md"].filter(Boolean).join(" and ");
	return `The delegating session has accumulated project memory under \`${memRoot}\` — read ${files} there before starting if it's useful context.`;
}

// ── Formatting ──

function formatElapsed(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
	return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
	if (!model) return undefined;
	const m = model.toLowerCase();
	if (m.includes("claude")) return 200_000;
	if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
	if (m.includes("gemini")) return 1_000_000;
	return undefined;
}

/** Context-usage gauge: "18.0%/200k" when the window is known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
	if (!contextWindow) return `${formatTokens(tokens)} ctx`;
	const pct = (tokens / contextWindow) * 100;
	const maxStr =
		contextWindow >= 1_000_000
			? `${(contextWindow / 1_000_000).toFixed(1)}M`
			: `${Math.round(contextWindow / 1000)}k`;
	return `${pct.toFixed(1)}%/${maxStr}`;
}

/** Dim usage segments for a completed subagent: "↑in ↓out R… W… $cost". */
function formatUsageSegments(stats: SessionStats): string[] {
	const segs: string[] = [];
	if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
	if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
	if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
	if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
	if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
	return segs;
}

/** First text block of a tool result's content, or "" when it has none. */
function firstContentText(content: ReadonlyArray<{ type: string; text?: string }>): string {
	const first = content[0];
	return first && first.type === "text" && typeof first.text === "string" ? first.text : "";
}

// ── Running-subagent state ──

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
	name: string;
	task: string;
	summary: string;
	sessionFile?: string;
	/** Canonical session header id, used for follow-ups via subagent_message. */
	sessionId?: string;
	exitCode: number;
	elapsed: number;
	error?: string;
	/** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
	errorMessage?: string;
	/** Aggregate usage/model/tool stats parsed from the completed session file. */
	stats?: SessionStats;
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
	id: string;
	name: string;
	task: string;
	agent?: string;
	surface: string;
	startTime: number;
	sessionFile: string;
	launchScriptFile?: string;
	abortController?: AbortController;
	/** Set when the owning session is going away but the child should live on. */
	detached?: boolean;
	/** Widget state: `starting` until the first `pane list` probe answers. */
	state: SubagentState;
	/** Last tool the child called, as seen in its session tail. */
	lastTool?: string;
}

/**
 * Subagents that finished recently, kept on the widget for a moment so the row
 * can flip from `working` to `done`/`failed` instead of vanishing.
 */
const finishedSubagents: StatusEntry[] = [];
const FINISHED_WIDGET_TTL_MS = 10_000;
const FINISHED_WIDGET_LIMIT = 3;

function persistLive(r: RunningSubagent): void {
	writeLive({
		id: r.id,
		name: r.name,
		task: r.task,
		agent: r.agent,
		surface: r.surface,
		startTime: r.startTime,
		sessionFile: r.sessionFile,
		launchScriptFile: r.launchScriptFile,
	});
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();

// When this extension is loaded inside a subagent that itself spawns children,
// `child.ts` runs in the same process and needs to know whether this session
// still has children in flight — so it can suppress auto-exit and keep the
// session open until they all report back. Expose a live count through a
// process-global symbol both modules share. (child.ts reads it; if absent it
// assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

/**
 * Names claimed by spawns that are mid-launch but not yet registered in
 * `runningSubagents`. Parallel `subagent` tool calls run their synchronous
 * prefix (name defaulting) before any of them finishes `launchSubagent` and
 * registers, so without this they'd all see an empty map and pick the same
 * name. Reserved synchronously when a default name is chosen and released once
 * the subagent registers (or its launch fails).
 */
const reservedNames = new Set<string>();

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session. Considers (a) currently-running subagents, (b) names
 * reserved by parallel in-flight spawns, and (c) every name already recorded in
 * the spawner's persistent registry — so a defaulted name never collides with a
 * finished subagent either.
 */
function uniqueRunningName(base: string, registryNames?: Set<string>): string {
	const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
	for (const reserved of reservedNames) taken.add(reserved);
	if (registryNames) for (const n of registryNames) taken.add(n);
	if (!taken.has(base)) return base;
	let n = 2;
	while (taken.has(`${base}-${n}`)) n++;
	return `${base}-${n}`;
}

function resolveRunningByName(name: string): { running: RunningSubagent } | { error: string } {
	const requestedName = name.trim();
	if (!requestedName) {
		return { error: "Provide the exact display name of a running subagent." };
	}

	const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
	if (matches.length === 1) return { running: matches[0] };
	if (matches.length === 0) {
		const names = Array.from(runningSubagents.values()).map((r) => r.name);
		const hint = names.length
			? ` Currently running: ${[...new Set(names)].join(", ")}.`
			: " No subagents are currently running.";
		return { error: `No running subagent named "${requestedName}".${hint}` };
	}

	const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
	return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

/**
 * Type a follow-up message into a running subagent's live pane. Newlines are
 * collapsed to spaces because each newline submits a turn in the child's TUI
 * editor; a multi-line message would otherwise fire as several partial turns.
 */
function steerSubagent(
	running: RunningSubagent,
	message: string,
	send: (surface: string, command: string) => void = sendCommand,
): { ok: true } | { error: string } {
	const flattened = message.replace(/\s*\n\s*/g, " ").trim();
	try {
		send(running.surface, flattened);
		return { ok: true };
	} catch (error: any) {
		return {
			error:
				`Failed to deliver message to subagent "${running.name}" via herdr: ` +
				`${error?.message ?? String(error)}`,
		};
	}
}

function handleSubagentSteer(
	params: { name?: string; message?: string },
	send: (surface: string, command: string) => void = sendCommand,
) {
	const message = params.message?.trim();
	if (!message) {
		const err = "`message` is required to steer a running subagent.";
		return { content: [{ type: "text" as const, text: err }], details: { error: err } };
	}

	const resolved = resolveRunningByName(params.name ?? "");
	if ("error" in resolved) {
		return {
			content: [{ type: "text" as const, text: resolved.error }],
			details: { error: resolved.error },
		};
	}

	const running = resolved.running;
	const steer = steerSubagent(running, message, send);
	if ("error" in steer) {
		return {
			content: [{ type: "text" as const, text: steer.error }],
			details: { error: steer.error, id: running.id, name: running.name },
		};
	}

	// The child picks this up at its next turn boundary, so it is no longer
	// parked on a question even if the last probe still said `waiting`.
	running.state = "working";
	updateWidget();

	return {
		content: [
			{
				type: "text" as const,
				text:
					`Message delivered to running subagent "${running.name}". It picks this up at its next ` +
					`turn boundary. If it exits, its result still arrives as a steer message.`,
			},
		],
		details: { id: running.id, name: running.name, status: "steered" },
	};
}

function resolveResultPresentation(
	result: Pick<SubagentResult, "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage">,
	name: string,
): string {
	// Name is the persistent handle: the same name steers a running subagent or
	// resumes a finished one, so follow-ups always reference it.
	const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

	if (result.errorMessage) {
		// Auto-retry exhausted or another agent-loop error. The subagent did not
		// produce a usable result — surface the underlying provider/network failure
		// so the caller can decide whether to retry, resume, or change approach
		// instead of silently treating the run as completed.
		return (
			`Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
			`(provider/agent error — auto-retry exhausted).\n\n` +
			`Error: ${result.errorMessage}\n\n` +
			`The subagent did not produce a result. You can retry by spawning a new ` +
			`subagent or resume the session with subagent_message.${sessionRef}`
		);
	}

	return result.exitCode !== 0
		? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
		: `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

// ── Widget ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
let latestPi: ExtensionAPI | null = null;

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;
/** Ticks since the widget started; the state probe runs every third one. */
let widgetTick = 0;
/** One `pane list` probe at a time. */
let stateProbeInFlight = false;
/** The `alt+w` toggle: false hides the widget without stopping the watchers. */
let showWidget = true;

/**
 * Render the running-subagent widget from the in-memory registry. The box
 * itself is `renderStatus` in `./status.ts`; this only maps registry entries
 * onto its row model.
 */
function renderSubagentWidgetLines(
	agents: RunningSubagent[],
	width: number,
	now = Date.now(),
): string[] {
	return renderStatus(
		agents.map((agent) => ({
			name: agent.name,
			agent: agent.agent,
			startTime: agent.startTime,
			state: agent.state,
			lastTool: agent.lastTool,
		})),
		width,
		now,
	);
}

/** Entries for the widget: recently finished rows first, then everything running. */
function widgetEntries(now = Date.now()): StatusEntry[] {
	// Drop finished rows that aged out, keeping the list short.
	for (let i = finishedSubagents.length - 1; i >= 0; i--) {
		const entry = finishedSubagents[i];
		if (now - (entry.endTime ?? now) > FINISHED_WIDGET_TTL_MS) finishedSubagents.splice(i, 1);
	}
	return [...finishedSubagents, ...Array.from(runningSubagents.values()).map(toStatusEntry)];
}

function toStatusEntry(running: RunningSubagent): StatusEntry {
	return {
		name: running.name,
		agent: running.agent,
		startTime: running.startTime,
		state: running.state,
		lastTool: running.lastTool,
	};
}

/**
 * Keep a finished row on the widget for a few seconds, so the last thing the
 * user sees is `✓ done` rather than the row disappearing mid-run.
 */
function recordFinished(running: RunningSubagent, exitCode: number): void {
	finishedSubagents.unshift({
		name: running.name,
		agent: running.agent,
		startTime: running.startTime,
		state: exitCode === 0 ? "done" : "failed",
		lastTool: running.lastTool,
		endTime: Date.now(),
		exitCode,
	});
	while (finishedSubagents.length > FINISHED_WIDGET_LIMIT) finishedSubagents.pop();
}

/** `pi.sendMessage`, tolerating the stale-after-session-replacement throw from a watcher that outlived its session. */
function sendResult(pi: ExtensionAPI, ...args: Parameters<ExtensionAPI["sendMessage"]>): void {
	try {
		pi.sendMessage(...args);
	} catch {
		/* the session this watcher belonged to is gone; nobody is left to tell */
	}
}

function updateWidget(): void {
	try {
		paintWidget();
	} catch {
		// The session was replaced or reloaded under a watcher that outlived it: its
		// captured ctx is stale and any touch throws. Drop it; the new session's own
		// session_start installs a fresh one.
		latestCtx = null;
	}
}

function paintWidget(): void {
	if (!latestCtx?.hasUI) return;

	const entries = widgetEntries();
	if (!showWidget || entries.length === 0) {
		latestCtx.ui.setWidget("subagent-status", undefined);
		if (widgetInterval) {
			clearInterval(widgetInterval);
			widgetInterval = null;
			(globalThis as any)[WIDGET_INTERVAL_KEY] = null;
		}
		return;
	}

	latestCtx.ui.setWidget(
		"subagent-status",
		(_tui: unknown, theme: { fg(color: string, text: string): string }) => ({
			invalidate() {},
			render(width: number) {
				return renderStatus(entries, width, Date.now(), (text) => theme.fg("accent", text));
			},
		}),
		{ placement: "aboveEditor" },
	);
}

/**
 * One `pane list` per probe covers every running subagent, and herdr reports
 * state only — never the tool in flight. `readLastTool` fills that column from
 * the child's own transcript.
 *
 * Failures leave the previous state alone: a probe that cannot answer is not
 * evidence a pane is gone.
 */
async function probeSubagentStates(): Promise<void> {
	if (stateProbeInFlight) return;
	const running = Array.from(runningSubagents.values());
	if (running.length === 0) return;
	if (!isMuxAvailable()) return;

	stateProbeInFlight = true;
	try {
		const states = await readPaneStates(running.map((agent) => agent.surface));
		if (states.size === 0) return;
		for (const agent of running) {
			const pane = states.get(agent.surface);
			if (!pane) continue;
			agent.state = mergeProbedState(agent.state, paneStateToStatus(pane));
			const tool = readLastTool(agent.sessionFile);
			if (tool) agent.lastTool = tool;
		}
	} catch {
		// A status probe must never take the parent down.
	} finally {
		stateProbeInFlight = false;
	}
}

const WIDGET_REFRESH_MS = 1000;
/** Probe `pane list` every third tick; the elapsed clock ticks every one. */
const STATE_PROBE_EVERY_TICKS = 3;

function startWidgetRefresh(): void {
	if (widgetInterval) return;
	widgetTick = 0;
	updateWidget(); // immediate first render
	widgetInterval = setInterval(() => {
		widgetTick += 1;
		if (widgetTick % STATE_PROBE_EVERY_TICKS === 0) void probeSubagentStates();
		updateWidget();
	}, WIDGET_REFRESH_MS);
	(globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

// ── Launch ──

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready (for
 * example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function getShellReadyDelayMs(): number {
	const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

/** `PI_SUBAGENT_DEPTH` this process runs at (0 for the main session). */
function currentSubagentDepth(): number {
	const raw = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
	return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** The depth a child launched from this process gets. */
const CHILD_SUBAGENT_DEPTH = currentSubagentDepth() + 1;

function muxUnavailableResult() {
	return {
		content: [
			{
				type: "text" as const,
				text: `Subagents require herdr. ${muxSetupHint()}`,
			},
		],
		details: { error: "herdr not available" },
	};
}

function resolveLaunchBehavior(agentDefs: AgentExtras | null): {
	sessionMode: SubagentSessionMode;
	seededSessionMode: "lineage-only" | "fork" | null;
	inheritsConversationContext: boolean;
	taskDelivery: "direct" | "artifact";
} {
	const sessionMode = agentDefs?.sessionMode ?? "standalone";
	const inheritsConversationContext = sessionMode === "fork";
	return {
		sessionMode,
		seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
		inheritsConversationContext,
		taskDelivery: inheritsConversationContext ? "direct" : "artifact",
	};
}

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
function resolveResumeLaunchBehavior(): { autoExit: boolean } {
	return { autoExit: true };
}

/**
 * The session model to hand a child as its last-resort default.
 *
 * A virtual model (`foreman/hybrid`) is registered by the model-fallback
 * extension, which a sandboxed child never loads — passing it as `--model`
 * would make the child fail to resolve its model, so it is skipped and the
 * child falls back to pi's own configured default.
 */
function sessionModelId(ctx: Pick<ExtensionContext, "model">): string | undefined {
	const model = ctx.model;
	if (!model) return undefined;
	if (model.provider === "foreman") return undefined;
	// Qualify with the provider: a bare id resolves to the base provider in the
	// child, which defeats pi-multi-account failover (anthropic-account-2/...).
	return model.provider ? `${model.provider}/${model.id}` : model.id;
}

function sanitizeName(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, "")
			.replace(/\s+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "") || "subagent"
	);
}

function randomId(): string {
	return Math.random().toString(16).slice(2, 10);
}

/**
 * Launch a subagent: creates the herdr pane, builds the command, and sends it.
 * Returns a RunningSubagent — does NOT poll.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
	params: SubagentParamsType,
	ctx: Pick<ExtensionContext, "sessionManager" | "cwd" | "model" | "thinkingLevel">,
	options?: { surface?: string },
): Promise<RunningSubagent> {
	const startTime = Date.now();
	const id = randomId();

	// The tool always resolves a name before calling (defaulting to the agent
	// name), so this is only the type-level fallback.
	const name = params.name ?? params.agent;
	const agentDefs = params.agent ? findAgent(params.agent, ctx.cwd) : null;
	const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);

	// Model and thinking come from lib/model-policy: env overrides, then the
	// agent's tier/thinking, then the session's own model. No ids in agent files.
	const resolved =
		agentDefs !== null
			? resolveModel(
					{
						name: agentDefs.name,
						model: agentDefs.model,
						tier: agentDefs.tier,
						thinking: agentDefs.thinking,
					},
					process.env,
					{ model: sessionModelId(ctx), thinking: ctx.thinkingLevel },
				)
			: {};
	const effectiveModel = params.model ?? resolved.model;
	const effectiveThinking = resolved.thinking;
	const effectiveTools = agentDefs?.tools?.join(",");
	const effectiveSkills = agentDefs?.skills;
	const autoExit = agentDefs?.autoExit ?? true;

	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("No session file");
	const sessionId = ctx.sessionManager.getSessionId();
	const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

	const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
	const targetCwdForSession = effectiveCwd ?? ctx.cwd;
	const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

	// A deterministic session file path for this subagent, so parallel launches
	// never race over which file is theirs.
	const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
	const uuid = [id, randomId(), randomId(), Math.random().toString(16).slice(2, 6)].join("-");
	const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

	// Use a pre-created surface (parallel mode) or create a new one. For new
	// surfaces, pause briefly so the shell is ready before sending the command.
	const surfacePreCreated = !!options?.surface;
	const surface = options?.surface ?? createSurface(name);
	if (!surfacePreCreated) {
		await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, getShellReadyDelayMs()));
	}

	const launchBehavior = resolveLaunchBehavior(agentDefs);

	if (launchBehavior.seededSessionMode) {
		seedSubagentSessionFile({
			mode: launchBehavior.seededSessionMode,
			parentSessionFile: sessionFile,
			childSessionFile: subagentSessionFile,
			childCwd: targetCwdForSession,
		});
	}

	const { inheritsConversationContext } = launchBehavior;

	// Build the task message. Only full-context fork mode inherits prior
	// conversation state; blank-session modes need the wrapper instructions and
	// artifact-backed handoff.
	const modeHint = autoExit
		? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
		: "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
	const summaryInstruction = autoExit
		? "Your FINAL assistant message should summarize what you accomplished."
		: "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";

	// The identity is the agent body plus the shared worker rules
	// (references/worker-common.md). It goes into the child's system prompt so it
	// survives compaction; `system-prompt: replace` swaps it for the default one.
	const identity = agentDefs ? composeWorkerPrompt(agentDefs) : null;
	const systemPromptMode = identity ? (agentDefs?.systemPromptMode ?? "append") : null;
	const identityInSystemPrompt = systemPromptMode && identity ? identity : null;
	const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
	const memoryBlock = inheritsConversationContext
		? ""
		: (() => {
				const pointer = memoryContextPointer(ctx.cwd, sessionId);
				return pointer ? `\n\n${pointer}` : "";
			})();
	const fullTask = inheritsConversationContext
		? params.task
		: `${roleBlock}${memoryBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;

	// ── Pi CLI path ──
	const parts: string[] = ["pi"];
	parts.push("--session", shellEscape(subagentSessionFile));
	parts.push("-e", shellEscape(CHILD_EXTENSION_PATH));

	// Resolve the config dir the child sees: a target-local .pi/agent/ wins, else
	// the propagated global dir. Captured once so the launch env and the resume
	// snapshot agree.
	const resolvedAgentDir =
		localAgentDir && existsSync(localAgentDir) ? localAgentDir : process.env.PI_CODING_AGENT_DIR ?? null;

	// Default-deny model: when an agent restricts its tools (or is granted the
	// spawning toolset), we disable global extension discovery and re-enable only
	// the extensions backing the whitelisted tools. Bare/fork spawns with no tool
	// restriction keep their full default toolset and all global extensions.
	const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { grantSpawning });

	// Snapshot the fully-resolved sandbox beside the session file so a later
	// `subagent_message({ name })` resume can replay the exact same restriction
	// instead of relaunching pi with all global extensions + tools.
	const loadout: SubagentLoadout = {
		agent: params.agent ?? null,
		toolAllowlist,
		model: effectiveModel ?? null,
		thinking: effectiveThinking ?? null,
		systemPromptMode: systemPromptMode ?? null,
		identity: identityInSystemPrompt,
		spawnable: agentDefs?.subagentAgents ?? null,
		autoExit,
		cwd: effectiveCwd ?? null,
		agentDir: resolvedAgentDir,
		taskTitle: params.title?.trim() ? taskTitleOf(params.title) : taskTitleOf(params.task, effectiveCwd ?? undefined),
	};
	writeSubagentLoadout(subagentSessionFile, loadout);

	// Apply model, identity and the default-deny tool/extension restriction via
	// the shared helper (same code path resume uses — they can't drift).
	applySandboxToParts(parts, loadout, { artifactDir, name });

	// Build env prefix: subagent identity + config dir propagation + spawn
	// allowlist + depth (bash-guard switches to its headless floor at depth ≥ 1).
	const envParts: string[] = [];

	if (resolvedAgentDir) {
		envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resolvedAgentDir)}`);
	}

	if (grantSpawning && agentDefs?.subagentAgents) {
		envParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(agentDefs.subagentAgents.join(","))}`);
	}
	envParts.push(`PI_SUBAGENT_DEPTH=${CHILD_SUBAGENT_DEPTH}`);
	envParts.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
	if (loadout.taskTitle) envParts.push(`PI_SUBAGENT_TASK=${shellEscape(loadout.taskTitle)}`);
	if (params.agent) {
		envParts.push(`PI_SUBAGENT_AGENT=${shellEscape(params.agent)}`);
	}
	if (autoExit) {
		envParts.push("PI_SUBAGENT_AUTO_EXIT=1");
	}
	envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
	envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
	envParts.push(`PI_SUBAGENT_SURFACE=${shellEscape(surface)}`);
	const envPrefix = envParts.join(" ") + " ";

	// Pass task and skill prompts to the sub-agent. Only full-context fork mode
	// gets a direct task argument because it already inherits the parent
	// conversation. Blank-session modes use artifact-backed handoff so the
	// wrapper instructions arrive as the initial user message.
	let taskArg: string;
	if (launchBehavior.taskDelivery === "direct") {
		taskArg = fullTask;
	} else {
		const artifactTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const artifactPath = join(
			artifactDir,
			`context/${sanitizeName(name)}-${artifactTimestamp}.md`,
		);
		mkdirSync(dirname(artifactPath), { recursive: true });
		writeFileSync(artifactPath, fullTask, "utf8");
		taskArg = `@${artifactPath}`;
	}

	for (const promptArg of buildPiPromptArgs({
		effectiveSkills,
		taskDelivery: launchBehavior.taskDelivery,
		taskArg,
	})) {
		parts.push(shellEscape(promptArg));
	}

	// A param cwd overrides the agent default and supports absolute and relative
	// paths. Computed above so session placement, PI_CODING_AGENT_DIR and cd agree.
	const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";

	const piCommand = cdPrefix + envPrefix + parts.join(" ");
	const command = `${piCommand}; echo '__SUBAGENT_DONE_'$?'__'`;
	const launchScriptFile = join(
		artifactDir,
		"subagent-scripts",
		`${sanitizeName(name)}-${id}.sh`,
	);
	sendLongCommand(surface, command, {
		scriptPath: launchScriptFile,
		scriptPreamble: [
			`# Subagent launch script for ${name}`,
			`# Generated: ${new Date().toISOString()}`,
			`# Session: ${subagentSessionFile}`,
			`# Surface: ${surface}`,
		].join("\n"),
	});

	const running: RunningSubagent = {
		id,
		name,
		task: params.task,
		agent: params.agent,
		surface,
		startTime,
		sessionFile: subagentSessionFile,
		launchScriptFile,
		state: "starting",
	};

	runningSubagents.set(id, running);
	persistLive(running);
	return running;
}

/**
 * Detect an `ask_question` signal from a still-running subagent and notify the
 * caller without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask` file and its own watcher, so parallel questions from
 * multiple subagents are delivered independently. The file is deleted after
 * delivery so it fires once per question (a subagent may ask again later).
 */
function deliverPendingQuestion(running: RunningSubagent): void {
	const askFile = `${running.sessionFile}.ask`;
	let payload: any = null;
	try {
		if (!existsSync(askFile)) return;
		payload = JSON.parse(readFileSync(askFile, "utf-8"));
	} catch {
		// Malformed/part-way-written file — drop it and move on.
	}
	try {
		unlinkSync(askFile);
	} catch {
		// Best-effort: a second attempt to delete an already-delivered question.
	}
	if (!payload?.question) return;

	// Parked on a question: herdr will report the pane as blocked or idle, and
	// neither tells the user *why*. The parent knows, so record it locally.
	running.state = "waiting";
	updateWidget();

	const name = running.name; // unique per session (deduped at spawn) — targets the reply
	const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
	const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
	const replyHint = `\n\nReply with subagent_message({ name: "${name}", message: "…" }) — the same name works whether it is still running or has since exited. It stays open until you reply.`;

	latestPi?.sendMessage(
		{
			customType: "subagent_question",
			content: `Sub-agent "${name}" asks (${formatElapsed(elapsed)}):\n\n${payload.question}${replyHint}`,
			display: true,
			details: {
				name,
				agent: running.agent,
				question: payload.question,
				...(sessionId ? { sessionId } : {}),
			},
		},
		{ triggerTurn: true, deliverAs: "steer" },
	);
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts the
 * summary from the session file, cleans up the surface, and removes the entry
 * from runningSubagents.
 */
async function watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult> {
	const { name, task, surface, startTime, sessionFile } = running;

	try {
		const result = await pollForExit(surface, AbortSignal.any([signal, getModuleAbortSignal()]), {
			interval: 1000,
			sessionFile,
			onTick() {
				deliverPendingQuestion(running);
			},
		});

		const elapsed = Math.floor((Date.now() - startTime) / 1000);

		let summary: string;
		if (existsSync(sessionFile)) {
			const allEntries = getNewEntries(sessionFile, 0);
			summary =
				findLastAssistantMessage(allEntries) ??
				(result.errorMessage
					? `Subagent error: ${result.errorMessage}`
					: result.exitCode !== 0
						? `Sub-agent exited with code ${result.exitCode}`
						: "Sub-agent exited without output");
		} else {
			summary = result.errorMessage
				? `Subagent error: ${result.errorMessage}`
				: result.exitCode !== 0
					? `Sub-agent exited with code ${result.exitCode}`
					: "Sub-agent exited without output";
		}

		const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
		const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;

		closeSurface(surface);
		recordFinished(running, result.exitCode);
		runningSubagents.delete(running.id);
		removeLive(running.id);

		return {
			name,
			task,
			summary,
			sessionFile,
			...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
			exitCode: result.exitCode,
			elapsed,
			...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
			...(stats ? { stats } : {}),
		};
	} catch (err: any) {
		if (running.detached) {
			// Session replaced: leave the pane and the live entry for the next
			// session to adopt.
			return {
				name,
				task,
				summary: "Subagent detached.",
				exitCode: 0,
				elapsed: Math.floor((Date.now() - startTime) / 1000),
				error: "detached",
				sessionFile,
			};
		}
		removeLive(running.id);
		try {
			closeSurface(surface);
		} catch {
			// Best-effort: the pane may already be gone.
		}
		recordFinished(running, 1);
		runningSubagents.delete(running.id);

		if (signal.aborted) {
			return {
				name,
				task,
				summary: "Subagent cancelled.",
				exitCode: 1,
				elapsed: Math.floor((Date.now() - startTime) / 1000),
				error: "cancelled",
				sessionFile,
			};
		}
		return {
			name,
			task,
			summary: `Subagent error: ${err?.message ?? String(err)}`,
			exitCode: 1,
			elapsed: Math.floor((Date.now() - startTime) / 1000),
			error: err?.message ?? String(err),
		};
	}
}

// ── Test surface ──

export const __test__ = {
	renderSubagentWidgetLines,
	updateWidget,
	startWidgetRefresh,
	widgetEntries,
	recordFinished,
	finishedSubagents,
	getShellReadyDelayMs,
	currentSubagentDepth,
	findAgent,
	listAgents,
	readAgentExtras,
	resolveLaunchBehavior,
	resolveResumeLaunchBehavior,
	buildSubagentToolAllowlist,
	applySandboxToParts,
	buildPiPromptArgs,
	formatElapsed,
	formatTokens,
	formatContextUsage,
	contextWindowFor,
	formatUsageSegments,
	resolveRunningByName,
	uniqueRunningName,
	reservedNames,
	steerSubagent,
	handleSubagentSteer,
	resolveResultPresentation,
	runningSubagents,
	registerToolExtension,
	getToolExtensionPath,
	sessionModelId,
	sanitizeName,
};

// ── Extension entry ──

export default function subagentsExtension(pi: ExtensionAPI) {
	latestPi = pi;

	// `alt+w` toggles the status widget. Hiding the box must never hide a
	// result, so the watchers keep running either way.
	pi.registerShortcut("alt+w", {
		description: "Toggle the subagent status widget",
		handler: () => {
			showWidget = !showWidget;
			if (showWidget && (runningSubagents.size > 0 || finishedSubagents.length > 0)) {
				startWidgetRefresh();
			} else {
				updateWidget();
			}
		},
	});

	// Capture the UI context for widget updates.
	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		// pi runs multiple sessions in one process. A prior session's shutdown
		// aborts the shared module poll-abort controller; install a fresh one so
		// subagents spawned in this session aren't watched against a dead signal.
		const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
		if (!prevAbort || prevAbort.signal.aborted) {
			(globalThis as any)[POLL_ABORT_KEY] = new AbortController();
		}
		adoptOrphans(pi);
	});

	// Re-attach to children that outlived the session that launched them.
	function adoptOrphans(pi: ExtensionAPI): void {
		for (const e of readAdoptable()) {
			if (runningSubagents.has(e.id)) continue;
			const running: RunningSubagent = {
				id: e.id,
				name: e.name,
				task: e.task,
				agent: e.agent,
				surface: e.surface,
				startTime: e.startTime,
				sessionFile: e.sessionFile,
				launchScriptFile: e.launchScriptFile,
				state: "starting",
			};
			runningSubagents.set(e.id, running);
			const ctl = new AbortController();
			running.abortController = ctl;
			watchSubagent(running, ctl.signal)
				.then((result) => {
					updateWidget();
					if (result.error === "detached") return;
					sendResult(
						pi,
						{
							customType: "subagent_result",
							content: resolveResultPresentation(result, running.name),
							display: true,
							details: {
								name: running.name,
								task: running.task,
								agent: running.agent,
								exitCode: result.exitCode,
								elapsed: result.elapsed,
								sessionFile: result.sessionFile,
								...(result.sessionId ? { sessionId: result.sessionId } : {}),
								...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
								...(result.stats ? { stats: result.stats } : {}),
							},
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				})
				.catch(() => updateWidget());
		}
		if (runningSubagents.size > 0) startWidgetRefresh();
	}

	// Clean up on session shutdown.
	pi.on("session_shutdown", (event: { reason?: string }) => {
		// A replaced session (handoff, /new, /reload…) leaves its children
		// running for the next session to adopt; only a real quit kills them.
		const keepChildren = event?.reason !== undefined && event.reason !== "quit";
		if (widgetInterval) {
			clearInterval(widgetInterval);
			widgetInterval = null;
			(globalThis as any)[WIDGET_INTERVAL_KEY] = null;
		}
		const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
		if (moduleAbort) moduleAbort.abort();
		for (const agent of runningSubagents.values()) {
			agent.detached = keepChildren;
			agent.abortController?.abort();
		}
		runningSubagents.clear();
		finishedSubagents.length = 0;
	});

	// The spawning tools are always registered here. Whether a child process can
	// actually see/use them is governed by the parent's `--tools` allowlist and
	// by which extensions are loaded into the child (default-deny
	// --no-extensions + explicit -e). See launchSubagent().

	// ── subagent tool ──
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Spawn a sub-agent in a dedicated herdr pane. " +
			"This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
			"When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
			"DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
			"DO NOT fabricate, assume, or summarize results after calling this tool. " +
			"After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
		promptSnippet:
			"Spawn a sub-agent in a dedicated herdr pane. " +
			"This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
			"When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
			"DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. " +
			"DO NOT fabricate, assume, or summarize results after calling this tool. " +
			"After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
		parameters: SubagentParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// Prevent self-spawning (e.g. planner spawning another planner).
			const currentAgent = process.env.PI_SUBAGENT_AGENT;
			if (params.agent && currentAgent && params.agent === currentAgent) {
				return {
					content: [
						{
							type: "text",
							text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
						},
					],
					details: { error: "self-spawn blocked" },
				};
			}

			// Strict whitelist at every depth. The caller's permitted set is:
			//   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
			//   • a top-level session → every discoverable agent, i.e. exactly what
			//     `subagents_list` shows.
			// Every spawn must name an agent in that set. Without this guard a
			// missing or unknown `agent` silently launches an unrestricted,
			// full-toolset child.
			const permittedAgents = listAgents(ctx.cwd).map((agent) => agent.name);
			const permittedSet = new Set(permittedAgents);
			const permittedList = permittedAgents.join(", ") || "(none)";

			if (!params.agent) {
				return {
					content: [
						{
							type: "text",
							text: `You must specify which agent to spawn via the "agent" field. Available agents: ${permittedList}.`,
						},
					],
					details: { error: "agent required" },
				};
			} else if (!permittedSet.has(params.agent)) {
				return {
					content: [
						{
							type: "text",
							text:
								`You may not spawn the "${params.agent}" agent — it is not ` +
								`${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
								`Available agents: ${permittedList}.`,
						},
					],
					details: { error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent" },
				};
			}

			// Validate prerequisites (need herdr + a session file to derive the
			// artifact dir that hosts this session's name registry).
			if (!isMuxAvailable()) {
				return muxUnavailableResult();
			}

			if (!ctx.sessionManager.getSessionFile()) {
				return {
					content: [
						{
							type: "text",
							text: "Error: no session file. Start pi with a persistent session to use subagents.",
						},
					],
					details: { error: "no session file" },
				};
			}

			// This spawner session's artifact dir hosts its persistent name registry
			// (artifacts/<parentSessionId>/subagent-registry.json).
			const parentArtifactDir = getArtifactDir(
				ctx.sessionManager.getSessionDir(),
				ctx.sessionManager.getSessionId(),
			);

			// Default the cosmetic pane label to the agent name when omitted,
			// disambiguating against running subagents, in-flight reservations, and
			// every name already in the registry — so names stay unique across the
			// whole session, running or finished. Reserve the chosen name
			// synchronously (before any await) so parallel spawns don't collide.
			let reservedName: string | null = null;
			if (!params.name?.trim()) {
				const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
				params.name = uniqueRunningName(params.agent, registryNames);
				reservedName = params.name;
				reservedNames.add(reservedName);
			}

			// Launch the subagent (creates pane, sends command). Release the name
			// reservation once it registers in runningSubagents (or launch fails) —
			// from then on uniqueRunningName tracks it via the running map.
			let running: RunningSubagent;
			try {
				running = await launchSubagent(params, ctx);
			} finally {
				if (reservedName) reservedNames.delete(reservedName);
			}

			// Persist name → session so subagent_message({ name }) can resume this
			// subagent after it finishes (and after a pi restart). Done at launch,
			// not completion, so the handle exists even if the parent dies mid-run.
			registerName(parentArtifactDir, running.name, {
				sessionFile: running.sessionFile,
				sessionId: getSessionId(running.sessionFile),
			});

			// A separate AbortController for the watcher (the tool's signal
			// completes when we return).
			const watcherAbort = new AbortController();
			running.abortController = watcherAbort;

			startWidgetRefresh();

			// Fire-and-forget: start watching in background.
			watchSubagent(running, watcherAbort.signal)
				.then((result) => {
					updateWidget(); // reflect removal from Map immediately
					if (result.error === "detached") return;

					const presentation = resolveResultPresentation(result, running.name);

					sendResult(pi, 
						{
							customType: "subagent_result",
							content: presentation,
							display: true,
							details: {
								name: running.name,
								task: running.task,
								agent: running.agent,
								exitCode: result.exitCode,
								elapsed: result.elapsed,
								sessionFile: result.sessionFile,
								...(result.sessionId ? { sessionId: result.sessionId } : {}),
								...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
								...(result.stats ? { stats: result.stats } : {}),
							},
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				})
				.catch((err) => {
					updateWidget();
					sendResult(pi, 
						{
							customType: "subagent_result",
							content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
							display: true,
							details: { name: running.name, task: running.task, error: err?.message },
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				});

			// Return immediately.
			return {
				content: [
					{
						type: "text",
						text:
							`Sub-agent "${params.name}" launched and is now running in the background. ` +
							`Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
							`The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
							`Until then, move on to other work or tell the user you're waiting.`,
					},
				],
				details: {
					id: running.id,
					name: params.name,
					task: params.task,
					agent: params.agent,
					sessionFile: running.sessionFile,
					launchScriptFile: running.launchScriptFile,
					status: "started",
				},
			};
		},

		renderCall(args, theme) {
			const partialArgs = args as Record<string, unknown>;
			const agentName = typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
			const name =
				typeof partialArgs.name === "string" && partialArgs.name
					? partialArgs.name
					: agentName || "(unnamed)";
			const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
			// Only show the agent tag separately when a distinct cosmetic name was given.
			const agent = agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
			const cwdHint =
				typeof partialArgs.cwd === "string" && partialArgs.cwd
					? theme.fg("dim", ` in ${partialArgs.cwd}`)
					: "";
			let text = "○ " + theme.fg("toolTitle", theme.bold(name)) + agent + cwdHint;

			// Show a one-line task preview. renderCall is called repeatedly as the
			// model generates tool arguments, so args.task grows token by token; keep
			// it compact here — the expanded result view shows the full content.
			if (task) {
				const firstLine = task.split("\n").find((line) => line.trim()) ?? "";
				const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
				if (preview) {
					text += "\n" + theme.fg("toolOutput", preview);
				}
				const totalLines = task.split("\n").length;
				if (totalLines > 1) {
					text += theme.fg("muted", ` (${totalLines} lines)`);
				}
			}

			return new Text(text, 0, 0);
		},

		renderResult(result, _opts, theme) {
			const details = result.details as any;
			const name = details?.name ?? "(unnamed)";

			// "Started" result — tool returned immediately.
			if (details?.status === "started") {
				return new Text(
					theme.fg("accent", "⟳") + " " + theme.fg("toolTitle", theme.bold(name)) + theme.fg("dim", " — started"),
					0,
					0,
				);
			}

			// Fallback (shouldn't happen).
			const text = firstContentText(result.content);
			return new Text(theme.fg("dim", text), 0, 0);
		},
	});

	// ── subagents_list tool ──
	pi.registerTool({
		name: "subagents_list",
		label: "List Subagents",
		description:
			"List all available subagent definitions. " +
			"Scans the package roster, project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
			"Project-local agents override global ones with the same name.",
		promptSnippet:
			"List all available subagent definitions. " +
			"Scans the package roster, project-local .pi/agents/ and global ~/.pi/agent/agents/.",
		parameters: Type.Object({}),

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const list = listAgents(ctx.cwd);

			if (list.length === 0) {
				return {
					content: [{ type: "text", text: "No subagent definitions found." }],
					details: { agents: [] },
				};
			}

			const lines = list.map((a) => {
				const badge = a.source === "project" ? " (project)" : "";
				const desc = a.description ? ` — ${a.description}` : "";
				const tier = a.tier ? ` [${a.tier}]` : "";
				return `• ${a.name}${badge}${tier}${desc}`;
			});

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { agents: list },
			};
		},

		renderResult(result, _opts, theme) {
			const details = result.details as any;
			const agents = details?.agents ?? [];
			if (agents.length === 0) {
				return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
			}
			const lines = agents.map((a: any) => {
				const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
				const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
				const tier = a.tier ? theme.fg("dim", ` [${a.tier}]`) : "";
				return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${tier}${desc}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	// ── subagent_message tool ──
	pi.registerTool({
		name: "subagent_message",
		label: "Message Subagent",
		description:
			"Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
			"so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
			"if it has finished, your message resumes that session and continues it. " +
			"`name` and `message` are both required. " +
			"Steering a running subagent returns immediately with a local acknowledgement and does NOT, by itself, emit a new result. " +
			"Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
			"DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
			"DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
		promptSnippet:
			"Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
			"`name` and `message` are required. Steering returns immediately; resuming delivers its result later as a steer message. " +
			"Do not poll or fabricate results.",
		parameters: Type.Object({
			name: Type.String({
				description:
					"Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
			}),
			message: Type.String({
				description:
					"The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
			}),
		}),

		renderCall(args, theme) {
			const target = args.name ?? "(unknown)";
			return new Text(
				"○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
				0,
				0,
			);
		},

		renderResult(result, _opts, theme) {
			const details = result.details as any;

			if (details?.status === "steered") {
				return new Text(
					theme.fg("success", "✓") +
						" " +
						theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
						theme.fg("dim", " — message delivered"),
					0,
					0,
				);
			}

			if (details?.status === "started") {
				return new Text(
					theme.fg("accent", "⟳") +
						" " +
						theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
						theme.fg("dim", " — resumed"),
					0,
					0,
				);
			}

			// Fallback / error.
			const text = firstContentText(result.content);
			return new Text(theme.fg("dim", text), 0, 0);
		},

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const requestedName = params.name?.trim();
			if (!requestedName) {
				const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
				return { content: [{ type: "text" as const, text: err }], details: { error: err } };
			}

			if (!isMuxAvailable()) {
				return muxUnavailableResult();
			}

			// ── Steer a running subagent ──
			// A name that matches a currently-running subagent always steers it.
			const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
			if (runningMatch) {
				return handleSubagentSteer({ name: requestedName, message: params.message });
			}

			// ── Resume a finished session by name ──
			const message = params.message;
			const name = requestedName; // identity preservation: the resumed run reclaims its name
			const { autoExit } = resolveResumeLaunchBehavior();
			const startTime = Date.now();
			const id = randomId();

			// Resolve the name to its session file via this session's registry.
			const parentArtifactDir = getArtifactDir(
				ctx.sessionManager.getSessionDir(),
				ctx.sessionManager.getSessionId(),
			);
			const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
			if (!entry) {
				const known = Object.keys(readNameRegistry(parentArtifactDir));
				const err =
					`No subagent named "${requestedName}" in this session. ` +
					(known.length > 0
						? `Known subagents: ${known.join(", ")}.`
						: "No subagents have been spawned in this session yet.");
				return { content: [{ type: "text" as const, text: err }], details: { error: err } };
			}

			const sessionPath = entry.sessionFile;
			if (!sessionPath || !existsSync(sessionPath)) {
				const err =
					`Subagent "${requestedName}" is registered but its session file is gone ` +
					`(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
				return { content: [{ type: "text" as const, text: err }], details: { error: err } };
			}

			// Guard: never resume a session that is still running — two processes
			// mutating the same .jsonl corrupts it. Steer it by name instead.
			for (const r of runningSubagents.values()) {
				if (resolve(r.sessionFile) === resolve(sessionPath)) {
					return handleSubagentSteer({ name: r.name, message: params.message });
				}
			}

			// Reconstruct the sandbox from the snapshot written at spawn time.
			// Without it we cannot safely resume: relaunching bare would load every
			// global extension + the full toolset. Refuse rather than escalate.
			const loadout = readSubagentLoadout(sessionPath);
			if (!loadout) {
				const err =
					`Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
					`(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
					`Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
					`Re-run the task as a fresh subagent instead.`;
				return { content: [{ type: "text" as const, text: err }], details: { error: err } };
			}

			const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

			// Record the entry count before resuming so we can extract new messages.
			// Count lines cheaply (no per-line JSON.parse) so resuming a large
			// transcript doesn't block the UI.
			const entryCountBefore = countSessionEntryLines(sessionPath);

			const surface = createSurface(name);
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, getShellReadyDelayMs()));

			// Build the pi resume command.
			const parts = ["pi", "--session", shellEscape(sessionPath)];
			parts.push("-e", shellEscape(CHILD_EXTENSION_PATH));

			const sessionId = ctx.sessionManager.getSessionId();
			const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

			// Replay the model, identity, and default-deny tool/extension sandbox.
			applySandboxToParts(parts, loadout, { artifactDir, name });

			let resumeMsgFile: string | undefined;
			if (params.message) {
				const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
				resumeMsgFile = join(
					artifactDir,
					"subagent-resume",
					`${sanitizeName(name)}-${msgTimestamp}.md`,
				);
				mkdirSync(dirname(resumeMsgFile), { recursive: true });
				writeFileSync(resumeMsgFile, message, "utf8");
				parts.push(shellEscape(`@${resumeMsgFile}`));
			}

			// Build the env prefix — replay the snapshot's config dir + spawn
			// whitelist so the resumed process resolves the same agents/extensions
			// and keeps the same nested-spawn restriction it originally ran with.
			const resumeEnvParts: string[] = [];
			const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
			if (resumeAgentDir) {
				resumeEnvParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resumeAgentDir)}`);
			}
			if (loadout.spawnable && loadout.spawnable.length > 0) {
				resumeEnvParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`);
			}
			if (loadout.agent) {
				resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`);
			}
			resumeEnvParts.push(`PI_SUBAGENT_DEPTH=${CHILD_SUBAGENT_DEPTH}`);
			resumeEnvParts.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
			if (loadout.taskTitle) resumeEnvParts.push(`PI_SUBAGENT_TASK=${shellEscape(loadout.taskTitle)}`);
			resumeEnvParts.push(`PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`);
			resumeEnvParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
			resumeEnvParts.push(`PI_SUBAGENT_SURFACE=${shellEscape(surface)}`);
			if (autoExit) {
				resumeEnvParts.push("PI_SUBAGENT_AUTO_EXIT=1");
			}
			const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

			// Resume in the subagent's original cwd so its tools operate where they
			// did before.
			const resumeCdPrefix = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";

			const command = `${resumeCdPrefix}${resumeEnvPrefix}${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;
			const launchScriptFile = join(
				artifactDir,
				"subagent-scripts",
				`${sanitizeName(name)}-resume-${Date.now()}.sh`,
			);
			sendLongCommand(surface, command, {
				scriptPath: launchScriptFile,
				scriptPreamble: [
					`# Subagent resume script for ${name}`,
					`# Generated: ${new Date().toISOString()}`,
					`# Session: ${sessionPath}`,
					`# Surface: ${surface}`,
					...(resumeMsgFile ? [`# Resume message file: ${resumeMsgFile}`] : []),
				].join("\n"),
			});

			// Register as a running subagent for widget tracking.
			const running: RunningSubagent = {
				id,
				name,
				task: message,
				surface,
				startTime,
				sessionFile: sessionPath,
				launchScriptFile,
				state: "starting",
			};
			runningSubagents.set(id, running);
			persistLive(running);
			startWidgetRefresh();

			// Fire-and-forget watcher.
			const watcherAbort = new AbortController();
			running.abortController = watcherAbort;

			watchSubagent(running, watcherAbort.signal)
				.then((result) => {
					updateWidget();
					if (result.error === "detached") return;

					const allEntries = getNewEntries(sessionPath, entryCountBefore);
					const summary =
						findLastAssistantMessage(allEntries) ??
						(result.errorMessage
							? `Subagent error: ${result.errorMessage}`
							: result.exitCode !== 0
								? `Resumed session exited with code ${result.exitCode}`
								: "Resumed session exited without new output");
					const presentation = resolveResultPresentation(
						{ ...result, summary, sessionFile: sessionPath, sessionId: resumedSessionId },
						name,
					);

					sendResult(pi, 
						{
							customType: "subagent_result",
							content: presentation,
							display: true,
							details: {
								name,
								task: message,
								exitCode: result.exitCode,
								elapsed: result.elapsed,
								sessionFile: sessionPath,
								sessionId: resumedSessionId,
								...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
							},
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				})
				.catch((err) => {
					updateWidget();
					sendResult(pi, 
						{
							customType: "subagent_result",
							content: `Resume error: ${err?.message ?? String(err)}`,
							display: true,
							details: { name, error: err?.message },
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
				});

			return {
				content: [{ type: "text", text: `Session "${name}" resumed.` }],
				details: {
					id,
					name,
					sessionId: resumedSessionId,
					sessionFile: sessionPath,
					launchScriptFile,
					status: "started",
				},
			};
		},
	});

	// ── subagent_result message renderer ──
	pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
		const details = message.details as any;
		if (!details) return undefined;

		return {
			invalidate() {},
			render(width: number): string[] {
				const name = details.name ?? "subagent";
				const exitCode = details.exitCode ?? 0;
				const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
				const failed = exitCode !== 0 || !!errorMessage;
				const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
				const bgFn = failed
					? (text: string) => theme.bg("toolErrorBg", text)
					: (text: string) => theme.bg("toolSuccessBg", text);
				const stats = (details.stats ?? null) as SessionStats | null;
				const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
				const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
				const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

				// Success: the icon already conveys "completed", so show
				// "N tools · duration". Failure: surface the failure reason.
				let header: string;
				if (failed) {
					const reason = errorMessage ? "failed (provider/agent error)" : `failed (exit ${exitCode})`;
					header = `${titleSegment}${theme.fg("error", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
				} else {
					const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
					header = `${titleSegment}${theme.fg("dim", toolPart)}`;
				}

				// Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
				let usageLine: string | null = null;
				if (stats) {
					const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
					if (stats.contextTokens > 0) {
						const window = contextWindowFor(stats.model);
						const ctxStr = formatContextUsage(stats.contextTokens, window);
						const pct = window ? (stats.contextTokens / window) * 100 : 0;
						const coloredCtx =
							pct > 90
								? theme.fg("error", ctxStr)
								: pct > 70
									? theme.fg("warning", ctxStr)
									: theme.fg("dim", ctxStr);
						segs.push(coloredCtx);
					}
					if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
				}

				const rawContent = typeof message.content === "string" ? message.content : "";

				// Clean summary (remove follow-up ref and leading label for display).
				const summary = rawContent
					.replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
					.replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
					.replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
					.replace(
						new RegExp(
							`^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
						),
						"",
					);

				// Build content for the box.
				const contentLines = [header];
				if (usageLine) contentLines.push(usageLine);

				if (options.expanded) {
					// Full view: complete summary + session info.
					if (summary) {
						for (const line of summary.split("\n")) {
							contentLines.push(line.slice(0, width - 6));
						}
					}
					if (details.name || details.sessionFile) {
						contentLines.push("");
						if (details.name) {
							contentLines.push(
								theme.fg("dim", `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`),
							);
						}
						if (details.sessionFile) {
							contentLines.push(theme.fg("muted", `Session file: ${details.sessionFile}`));
						}
					}
				} else {
					// Collapsed: preview + expand hint.
					if (summary) {
						const previewLines = summary.split("\n").slice(0, 5);
						for (const line of previewLines) {
							contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
						}
						const totalLines = summary.split("\n").length;
						if (totalLines > 5) {
							contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
						}
					}
					contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
				}

				// Render via Box for background + padding, with a blank line above
				// for separation.
				const box = new Box(1, 1, bgFn);
				box.addChild(new Text(contentLines.join("\n"), 0, 0));
				return ["", ...box.render(width)];
			},
		};
	});

	// ── subagent_question message renderer ──
	pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
		const details = message.details as any;
		if (!details) return undefined;

		return {
			invalidate() {},
			render(width: number): string[] {
				const name = details.name ?? "subagent";
				const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
				const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

				const icon = theme.fg("accent", "?");
				const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— asks a question")}`;

				const contentLines = [header];

				if (options.expanded) {
					contentLines.push("");
					contentLines.push(details.question ?? "");
					contentLines.push("");
					contentLines.push(theme.fg("dim", `Reply: subagent_message({ name: "${name}", message: "…" })`));
				} else {
					const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
					contentLines.push(theme.fg("dim", preview));
					contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
				}

				const box = new Box(1, 1, bgFn);
				box.addChild(new Text(contentLines.join("\n"), 0, 0));
				return ["", ...box.render(width)];
			},
		};
	});
}
