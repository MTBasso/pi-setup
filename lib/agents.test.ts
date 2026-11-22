/**
 * Tests for lib/agents.ts (agent discovery).
 *
 * Discovery is pointed at a temp fixture for the package's bundled agents, so
 * these tests do not depend on the shipped roster (`agents/*.md` is authored in
 * a later step). The user agent dir is redirected with PI_CODING_AGENT_DIR and
 * the project is a temp cwd, so neither the real user config nor an enclosing
 * repo's `.pi/agents` can leak in.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	PACKAGE_AGENTS_DIR,
	PACKAGE_ROOT,
	composeWorkerPrompt,
	discoverAgents,
	formatAgentList,
} from "./agents.ts";

let root: string;
let agentDir: string;
let cwd: string;
let fixturePackageDir: string;
let prevAgentDir: string | undefined;

const write = (dir: string, file: string, text: string) => {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, file), text);
};

const agentMd = (frontmatter: string, body = "body") => `---\n${frontmatter}\n---\n${body}\n`;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-agents-test-"));
	agentDir = path.join(root, "agent");
	cwd = path.join(root, "project");
	fixturePackageDir = path.join(root, "package", "agents");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	write(fixturePackageDir, "bundled-dev.md", agentMd("name: bundled-dev\ndescription: bundled worker\ntools: read, bash\ntier: mid\nthinking: medium"));
	write(fixturePackageDir, "bundled-planner.md", agentMd("name: bundled-planner\ndescription: bundled planner\ntools: [read, grep]\ntier: strong\nthinking: high"));
	prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

const discover = (scope: Parameters<typeof discoverAgents>[1] = "both") =>
	discoverAgents(cwd, scope, { packageAgentsDir: fixturePackageDir });

describe("package agents", () => {
	it("discovers the bundled roster from the package agents dir", () => {
		const { agents } = discover();
		const pkg = agents.filter((a) => a.source === "package");
		expect(pkg.map((a) => a.name).sort()).toEqual(["bundled-dev", "bundled-planner"]);

		const dev = pkg.find((a) => a.name === "bundled-dev");
		expect(dev?.filePath).toBe(path.join(fixturePackageDir, "bundled-dev.md"));
		expect(dev?.description).toBe("bundled worker");
		expect(dev?.systemPrompt.trim()).toBe("body");
		expect(dev?.tier).toBe("mid");
		expect(dev?.thinking).toBe("medium");
	});

	it("defaults to the package root's agents/ dir", () => {
		expect(PACKAGE_AGENTS_DIR).toBe(path.join(PACKAGE_ROOT, "agents"));

		// With no override, discovery reads the real bundled dir. That roster is
		// authored later, so assert equality with whatever is on disk rather than
		// with a fixed list: empty today, the nine roles after step 4.
		const shipped = fs.existsSync(PACKAGE_AGENTS_DIR)
			? fs.readdirSync(PACKAGE_AGENTS_DIR).filter((f) => f.endsWith(".md"))
			: [];
		const { agents } = discoverAgents(cwd, "user");
		const found = agents.filter((a) => a.source === "package").map((a) => a.filePath).sort();
		expect(found).toEqual(shipped.map((f) => path.join(PACKAGE_AGENTS_DIR, f)).sort());
	});

	it("loads package agents regardless of scope", () => {
		for (const scope of ["user", "project", "both"] as const) {
			const names = discover(scope).agents.filter((a) => a.source === "package").map((a) => a.name);
			expect(names.sort()).toEqual(["bundled-dev", "bundled-planner"]);
		}
	});

	it("returns no package agents when the bundled dir is missing", () => {
		const { agents } = discoverAgents(cwd, "user", { packageAgentsDir: path.join(root, "nope") });
		expect(agents.filter((a) => a.source === "package")).toEqual([]);
	});
});

describe("precedence", () => {
	it("a project agent overrides a bundled agent of the same name", () => {
		write(path.join(cwd, ".pi", "agents"), "dev.md", agentMd("name: bundled-dev\ndescription: project override\ntools: read"));

		const { agents, projectAgentsDir } = discover();
		expect(projectAgentsDir).toBe(path.join(cwd, ".pi", "agents"));

		const devs = agents.filter((a) => a.name === "bundled-dev");
		expect(devs).toHaveLength(1);
		expect(devs[0]?.source).toBe("project");
		expect(devs[0]?.description).toBe("project override");
		expect(devs[0]?.tools).toEqual(["read"]);
	});

	it("a user agent overrides a bundled agent of the same name", () => {
		write(path.join(agentDir, "agents"), "dev.md", agentMd("name: bundled-dev\ndescription: user override"));

		const dev = discover("both").agents.find((a) => a.name === "bundled-dev");
		expect(dev?.source).toBe("user");
		expect(dev?.description).toBe("user override");
	});

	it("a project agent wins over a user agent of the same name", () => {
		write(path.join(agentDir, "agents"), "dev.md", agentMd("name: bundled-dev\ndescription: user override"));
		write(path.join(cwd, ".pi", "agents"), "dev.md", agentMd("name: bundled-dev\ndescription: project override"));

		expect(discover("both").agents.find((a) => a.name === "bundled-dev")?.source).toBe("project");
	});
});

describe("frontmatter", () => {
	it("skips invalid files instead of failing discovery", () => {
		const dir = path.join(agentDir, "agents");
		write(dir, "no-name.md", agentMd("description: d"));
		write(dir, "no-desc.md", agentMd("name: no-desc"));
		write(dir, "empty.md", "");
		write(dir, "ok.md", agentMd("name: ok\ndescription: d"));

		const { agents } = discover();
		expect(agents.some((a) => a.filePath.endsWith("no-name.md"))).toBe(false);
		expect(agents.some((a) => a.filePath.endsWith("no-desc.md"))).toBe(false);
		expect(agents.some((a) => a.filePath.endsWith("empty.md"))).toBe(false);
		// The good file in the same directory still loads, and so do the package agents.
		expect(agents.find((a) => a.name === "ok")?.source).toBe("user");
		expect(agents.filter((a) => a.source === "package")).toHaveLength(2);
	});

	it("records an invalid tier/thinking in notes instead of throwing", () => {
		write(
			path.join(agentDir, "agents"),
			"bad.md",
			agentMd("name: bad\ndescription: d\ntier: huge\nthinking: ludicrous"),
		);
		write(path.join(agentDir, "agents"), "good.md", agentMd("name: good\ndescription: d\ntier: cheap\nthinking: xhigh"));

		const { agents } = discover("user");
		const bad = agents.find((a) => a.name === "bad");
		expect(bad).toBeDefined();
		expect(bad?.tier).toBeUndefined();
		expect(bad?.thinking).toBeUndefined();
		expect(bad?.notes).toHaveLength(2);
		expect(bad?.notes?.[0]).toMatch(/invalid tier "huge"/);
		expect(bad?.notes?.[1]).toMatch(/invalid thinking "ludicrous"/);

		const good = agents.find((a) => a.name === "good");
		expect(good?.tier).toBe("cheap");
		expect(good?.thinking).toBe("xhigh");
		expect(good?.notes).toBeUndefined();
	});

	it("accepts tools as a comma string and as an array", () => {
		write(path.join(agentDir, "agents"), "s.md", agentMd("name: t-string\ndescription: d\ntools: read, bash"));
		write(path.join(agentDir, "agents"), "a.md", agentMd("name: t-array\ndescription: d\ntools: [read, grep]"));

		const { agents } = discover("user");
		expect(agents.find((a) => a.name === "t-string")?.tools).toEqual(["read", "bash"]);
		expect(agents.find((a) => a.name === "t-array")?.tools).toEqual(["read", "grep"]);
	});

	it("yields no tools for a bad tools value or a missing one", () => {
		write(path.join(agentDir, "agents"), "bad.md", agentMd("name: t-bad\ndescription: d\ntools: 42"));
		write(path.join(agentDir, "agents"), "none.md", agentMd("name: t-none\ndescription: d"));

		const { agents } = discover("user");
		expect(agents.find((a) => a.name === "t-bad")).toBeDefined();
		expect(agents.find((a) => a.name === "t-bad")?.tools).toBeUndefined();
		expect(agents.find((a) => a.name === "t-none")?.tools).toBeUndefined();
	});

	it("parses model, ignores non-.md files, and strips frontmatter from the body", () => {
		write(path.join(agentDir, "agents"), "m.md", agentMd("name: with-model\ndescription: d\nmodel: some/model", "the prompt"));
		write(path.join(agentDir, "agents"), "notes.txt", agentMd("name: not-md\ndescription: d"));

		const { agents } = discover("user");
		expect(agents.find((a) => a.name === "with-model")?.model).toBe("some/model");
		expect(agents.find((a) => a.name === "with-model")?.systemPrompt.trim()).toBe("the prompt");
		expect(agents.some((a) => a.name === "not-md")).toBe(false);
	});
});

describe("project agents", () => {
	it("finds the nearest project agents dir upwards from cwd", () => {
		const projectAgents = path.join(cwd, ".pi", "agents");
		write(projectAgents, "p.md", agentMd("name: proj-only\ndescription: d"));
		const sub = path.join(cwd, "a", "b");
		fs.mkdirSync(sub, { recursive: true });

		const result = discoverAgents(sub, "both", { packageAgentsDir: fixturePackageDir });
		expect(result.projectAgentsDir).toBe(projectAgents);
		expect(result.agents.some((a) => a.name === "proj-only" && a.source === "project")).toBe(true);
	});

	it("gates project agents by scope", () => {
		write(path.join(cwd, ".pi", "agents"), "p.md", agentMd("name: proj-only\ndescription: d"));

		expect(discover("user").agents.some((a) => a.name === "proj-only")).toBe(false);
		expect(discover("project").agents.some((a) => a.name === "proj-only")).toBe(true);
		expect(discover("both").agents.some((a) => a.name === "proj-only")).toBe(true);
	});

	it("reports no project dir when there is none", () => {
		expect(discover().projectAgentsDir).toBeNull();
	});
});

describe("composeWorkerPrompt", () => {
	it("substitutes {{PACKAGE_ROOT}} and keeps the agent body", () => {
		const prompt = composeWorkerPrompt({ systemPrompt: "  read {{PACKAGE_ROOT}}/references/worker-common.md  " });
		expect(prompt).not.toContain("{{PACKAGE_ROOT}}");
		expect(prompt.startsWith(`read ${PACKAGE_ROOT}/references/worker-common.md`)).toBe(true);
		expect(prompt.endsWith("\n")).toBe(true);
	});

	it("falls back to the bare body when worker-common.md is absent", () => {
		const hasCommon = fs.existsSync(path.join(PACKAGE_ROOT, "references", "worker-common.md"));
		const prompt = composeWorkerPrompt({ systemPrompt: "only body" });
		if (hasCommon) {
			// Authored in a later step: the shared rules get appended.
			expect(prompt.startsWith("only body")).toBe(true);
			expect(prompt.length).toBeGreaterThan("only body".length);
		} else {
			expect(prompt).toBe("only body\n");
		}
	});
});

describe("formatAgentList", () => {
	it("lists up to maxItems and reports the remainder", () => {
		const agents = discover().agents;
		const all = formatAgentList(agents, 10);
		expect(all.remaining).toBe(0);
		expect(all.text).toContain("bundled-dev (package): bundled worker");

		const one = formatAgentList(agents, 1);
		expect(one.remaining).toBe(agents.length - 1);
		expect(formatAgentList([], 5)).toEqual({ text: "none", remaining: 0 });
	});
});
