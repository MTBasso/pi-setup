/**
 * Roster integrity: the nine bundled roles, their frontmatter, their tool
 * lists, and the retired-mode vocabulary that must not leak back in.
 *
 * Two independent readers on purpose. The frontmatter tests parse each
 * `agents/*.md` directly, so a broken file is reported by name and a stray
 * user-level agent of the same name on this machine cannot mask it; the
 * discovery test then goes through `discoverAgents` to prove the real loader
 * (package dir, user dir redirected to a temp dir) picks the same nine up with
 * valid tiers and no `notes`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PACKAGE_AGENTS_DIR, PACKAGE_ROOT, discoverAgents, isModelTier, isThinkingLevel } from "./agents.ts";

/** The nine roles carried over from foreman-pi, by agent-file name. */
const ROLES = [
	"backend-dev",
	"codebase-auditor",
	"frontend-dev",
	"planner",
	"plan-step-builder",
	"qa",
	"qa-bugfix",
	"reviewer",
	"shipper",
] as const;

/**
 * Built-in pi tool names (`allToolNames` in
 * `@earendil-works/pi-coding-agent/dist/core/tools/index.js`). A `tools:` entry
 * outside this set is either a typo or a foreman-era tool that no longer
 * exists (`safe_bash`), and either way the child would spawn without it.
 */
const KNOWN_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);

/** Vocabulary the retired orchestrator mode used; none of it survives the port. */
const RETIRED = [/\bforeman_delegate\b/, /\borchestrator mode\b/i, /\bsafe_bash\b/];

type Frontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	tier?: unknown;
	thinking?: unknown;
};

const readText = (file: string) => fs.readFileSync(file, "utf-8");

const agentFiles = () =>
	fs.readdirSync(PACKAGE_AGENTS_DIR)
		.filter((f) => f.endsWith(".md"))
		.sort();

const parsedAgent = (file: string) => {
	const { frontmatter, body } = parseFrontmatter<Frontmatter>(readText(file));
	return { frontmatter, body, base: path.basename(file, ".md") };
};

/** Every markdown file under a package directory, recursively. */
const markdownFiles = (dir: string): string[] => {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...markdownFiles(full));
		else if (entry.name.endsWith(".md")) out.push(full);
	}
	return out.sort();
};

let agentDir: string;
let cwd: string;
let prevAgentDir: string | undefined;

beforeEach(() => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-roster-test-"));
	agentDir = path.join(root, "agent");
	cwd = path.join(root, "project");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
});

describe("bundled roster", () => {
	it("ships exactly the nine roles, one file each", () => {
		expect(agentFiles()).toEqual(ROLES.map((r) => `${r}.md`).sort());
	});

	it("every role parses with a valid tier, thinking level and tool list", () => {
		for (const file of agentFiles()) {
			const { frontmatter, body, base } = parsedAgent(path.join(PACKAGE_AGENTS_DIR, file));

			expect(frontmatter.name, `${file}: name`).toBe(base);
			expect(typeof frontmatter.description, `${file}: description`).toBe("string");
			expect((frontmatter.description as string).length, `${file}: description`).toBeGreaterThan(20);
			// Delegation is the `subagent` tool now; the description is what the
			// parent sees in the agent list, so it has to name it.
			expect(frontmatter.description as string, `${file}: description names subagent`).toMatch(/\bsubagent\b/);

			expect(isModelTier(frontmatter.tier), `${file}: tier ${String(frontmatter.tier)}`).toBe(true);
			expect(isThinkingLevel(frontmatter.thinking), `${file}: thinking ${String(frontmatter.thinking)}`).toBe(true);

			const tools = typeof frontmatter.tools === "string" ? frontmatter.tools.split(",").map((t) => t.trim()) : [];
			expect(tools.length, `${file}: tools`).toBeGreaterThan(0);
			for (const tool of tools) {
				expect(KNOWN_TOOLS.has(tool), `${file}: unknown tool ${JSON.stringify(tool)}`).toBe(true);
			}
			expect(tools, `${file}: tools are unique`).toEqual([...new Set(tools)]);

			expect(body.trim().length, `${file}: body`).toBeGreaterThan(40);
			expect(body.trimStart().startsWith("You"), `${file}: body starts with the role statement`).toBe(true);
		}
	});

	it("keeps the read-only and scoped-write boundaries", () => {
		const tools = (role: string) => {
			const { frontmatter } = parsedAgent(path.join(PACKAGE_AGENTS_DIR, `${role}.md`));
			const raw = typeof frontmatter.tools === "string" ? frontmatter.tools : "";
			return raw.split(",").map((t) => t.trim()).filter(Boolean);
		};

		// Inspect and report only.
		expect(tools("reviewer")).not.toContain("write");
		expect(tools("reviewer")).not.toContain("edit");

		// `write` exists for their own artifact (.foreman/, the audit report, the
		// plan file); neither edits code.
		expect(tools("qa")).toContain("write");
		expect(tools("qa")).not.toContain("edit");
		expect(tools("codebase-auditor")).toContain("write");
		expect(tools("codebase-auditor")).not.toContain("edit");

		// Implementers change code.
		for (const role of ["backend-dev", "frontend-dev", "plan-step-builder", "qa-bugfix", "planner"]) {
			expect(tools(role), `${role} edits files`).toEqual(expect.arrayContaining(["write", "edit"]));
		}

		// Only the roles that must run commands get a shell.
		for (const role of ROLES) {
			expect(tools(role), `${role} can inspect`).toContain("read");
		}
	});

	it("loads through discovery as package agents with no ignored frontmatter", () => {
		const { agents } = discoverAgents(cwd, "user");
		const bundled = agents.filter((a) => a.source === "package");

		expect(bundled.map((a) => a.name).sort()).toEqual([...ROLES].sort());
		for (const agent of bundled) {
			expect(agent.notes, `${agent.name}: ${agent.notes?.join("; ")}`).toBeUndefined();
			expect(agent.tier).toBeDefined();
			expect(agent.thinking).toBeDefined();
			expect(agent.tools?.length).toBeGreaterThan(0);
		}
	});
});

describe("worker discipline", () => {
	const workerCommon = path.join(PACKAGE_ROOT, "references", "worker-common.md");

	it("ships the shared worker rules with the report contract", () => {
		expect(fs.existsSync(workerCommon)).toBe(true);
		const text = readText(workerCommon);

		expect(text).toContain("Package root: {{PACKAGE_ROOT}}");
		for (const heading of ["Discipline", "Running test suites", "Language", "Final report contract"]) {
			expect(text, heading).toContain(`### ${heading}`);
		}
		// The block the parent parses has to survive the port verbatim.
		expect(text).toContain("--- foreman-report ---");
		expect(text).toContain("--- end foreman-report ---");
		for (const field of ["Status:", "Summary:", "Files:", "Rulings:", "Blocked-on:", "Guard-denied:", "Rendered:"]) {
			expect(text, field).toContain(field);
		}
	});

	it("states the tool list is the boundary instead of a worker guard", () => {
		const text = readText(workerCommon);
		expect(text).toContain("`tools:` list is your boundary");
		// The removed guard's mechanics must not survive as instructions.
		expect(text).not.toMatch(/pathProblem|ctx\.root|worker-guard/i);
		// No pointer at a script this package does not ship.
		expect(text).not.toMatch(/scripts\/(run-suites|baseline-diff)\.mjs/);
	});
});

describe("handoff templates", () => {
	const templatesDir = path.join(PACKAGE_ROOT, "templates");
	const templates = ["handoff-prompt.md", "handoff-summary.md", "release-handoff-prompt.md", "review-handoff-prompt.md"];

	it("ships the four handoff shapes", () => {
		expect(markdownFiles(templatesDir).map((f) => path.basename(f)).sort()).toEqual([...templates].sort());
	});

	it("each template is a real document, not a stub", () => {
		for (const template of templates) {
			const text = readText(path.join(templatesDir, template));
			// Every template opens with a comment explaining when the crew skill fills it in.
			expect(text.startsWith("<!--"), template).toBe(true);
			expect(text.length, template).toBeGreaterThan(300);
		}
	});

	it("keeps the handoff contract fields the roster reads", () => {
		expect(readText(path.join(templatesDir, "handoff-prompt.md"))).toContain("Build instructions:");
		expect(readText(path.join(templatesDir, "release-handoff-prompt.md"))).toContain("Verdict: approve");
		expect(readText(path.join(templatesDir, "review-handoff-prompt.md"))).toContain("QA covered up to:");
	});
});

describe("retired vocabulary", () => {
	const scanRoots = [
		PACKAGE_AGENTS_DIR,
		path.join(PACKAGE_ROOT, "references"),
		path.join(PACKAGE_ROOT, "templates"),
	];

	it("does not mention foreman_delegate, orchestrator mode or safe_bash", () => {
		const files = scanRoots.flatMap((dir) => markdownFiles(dir));
		expect(files.length).toBeGreaterThanOrEqual(ROLES.length + 1 + 4);

		const hits: string[] = [];
		for (const file of files) {
			const text = readText(file);
			for (const pattern of RETIRED) {
				if (pattern.test(text)) hits.push(`${path.relative(PACKAGE_ROOT, file)}: ${pattern}`);
			}
		}
		expect(hits).toEqual([]);
	});

	it("names the subagent tool where delegation is described", () => {
		const text = readText(path.join(PACKAGE_ROOT, "templates", "handoff-prompt.md"));
		expect(text).toMatch(/`subagent`/);
	});
});
