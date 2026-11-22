/**
 * Tests for lib/model-policy.ts: tier -> model resolution and the
 * frontmatter tier/thinking parsing it depends on.
 *
 * The resolution order under test is
 *   FOREMAN_MODEL_<ROLE> > frontmatter `model` > FOREMAN_MODEL_<TIER> > session model
 * and thinking is FOREMAN_THINKING_<ROLE> > frontmatter `thinking` > session level.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentConfig, discoverAgents } from "./agents.ts";
import { resolveModel, roleEnvKey } from "./model-policy.ts";

const A = { name: "plan-step-builder", tier: "mid", thinking: "medium" } as const;

type Case = {
	label: string;
	agent: Pick<AgentConfig, "name" | "model" | "tier" | "thinking">;
	env: Record<string, string | undefined>;
	session: { model?: string; thinking?: string };
	expected: { model?: string; thinking?: string };
};

const table: Case[] = [
	{
		label: "no env: inherit the session model, frontmatter thinking wins over session level",
		agent: A,
		env: {},
		session: { model: "foreman/hybrid", thinking: "low" },
		expected: { model: "foreman/hybrid", thinking: "medium" },
	},
	{
		label: "no env and no session: only the frontmatter thinking is set",
		agent: A,
		env: {},
		session: {},
		expected: { model: undefined, thinking: "medium" },
	},
	{
		label: "tier env applies",
		agent: A,
		env: { FOREMAN_MODEL_MID: "p/m" },
		session: { model: "foreman/hybrid" },
		expected: { model: "p/m", thinking: "medium" },
	},
	{
		label: "another tier's env is ignored",
		agent: A,
		env: { FOREMAN_MODEL_STRONG: "p/s" },
		session: { model: "foreman/hybrid" },
		expected: { model: "foreman/hybrid", thinking: "medium" },
	},
	{
		label: "frontmatter model beats the tier env",
		agent: { ...A, model: "p/fm" },
		env: { FOREMAN_MODEL_MID: "p/m" },
		session: {},
		expected: { model: "p/fm", thinking: "medium" },
	},
	{
		label: "role env beats frontmatter model and the tier env",
		agent: { ...A, model: "p/fm" },
		env: { FOREMAN_MODEL_MID: "p/m", FOREMAN_MODEL_PLAN_STEP_BUILDER: "p/r" },
		session: { model: "foreman/hybrid" },
		expected: { model: "p/r", thinking: "medium" },
	},
	{
		label: "role thinking env beats frontmatter",
		agent: A,
		env: { FOREMAN_THINKING_PLAN_STEP_BUILDER: "high" },
		session: { thinking: "off" },
		expected: { model: undefined, thinking: "high" },
	},
	{
		label: "an invalid role thinking env falls through to frontmatter",
		agent: A,
		env: { FOREMAN_THINKING_PLAN_STEP_BUILDER: "bogus" },
		session: {},
		expected: { model: undefined, thinking: "medium" },
	},
	{
		label: "no frontmatter thinking: the session level applies",
		agent: { name: "x" },
		env: {},
		session: { thinking: "high" },
		expected: { model: undefined, thinking: "high" },
	},
	{
		label: "blank env values are ignored",
		agent: A,
		env: { FOREMAN_MODEL_MID: "  ", FOREMAN_MODEL_PLAN_STEP_BUILDER: "" },
		session: { model: "s/m" },
		expected: { model: "s/m", thinking: "medium" },
	},
	{
		label: "no tier: the tier env is never consulted",
		agent: { name: "x" },
		env: { FOREMAN_MODEL_MID: "p/m" },
		session: {},
		expected: { model: undefined, thinking: undefined },
	},
	{
		label: "role env applies even with no tier",
		agent: { name: "qa-bugfix" },
		env: { FOREMAN_MODEL_QA_BUGFIX: "p/q" },
		session: { model: "foreman/hybrid" },
		expected: { model: "p/q", thinking: undefined },
	},
];

describe("resolveModel", () => {
	for (const c of table) {
		it(c.label, () => {
			expect(resolveModel(c.agent, c.env, c.session)).toEqual(c.expected);
		});
	}

	it("resolves the documented order end to end", () => {
		const agent = { name: "reviewer", model: "p/agent", tier: "strong" as const, thinking: "high" as const };
		const session = { model: "foreman/hybrid", thinking: "low" };

		// 1. role env
		expect(resolveModel(agent, { FOREMAN_MODEL_REVIEWER: "p/role", FOREMAN_MODEL_STRONG: "p/tier" }, session).model).toBe(
			"p/role",
		);
		// 2. agent frontmatter model
		expect(resolveModel(agent, { FOREMAN_MODEL_STRONG: "p/tier" }, session).model).toBe("p/agent");
		// 3. tier env, once the frontmatter model is absent
		expect(resolveModel({ ...agent, model: undefined }, { FOREMAN_MODEL_STRONG: "p/tier" }, session).model).toBe("p/tier");
		// 4. session model
		expect(resolveModel({ ...agent, model: undefined }, {}, session).model).toBe("foreman/hybrid");
	});
});

describe("roleEnvKey", () => {
	it("upper-cases the agent name and turns separators into underscores", () => {
		expect(roleEnvKey("qa-bugfix")).toBe("QA_BUGFIX");
		expect(roleEnvKey("plan-step-builder")).toBe("PLAN_STEP_BUILDER");
		expect(roleEnvKey("codebase-auditor")).toBe("CODEBASE_AUDITOR");
		expect(roleEnvKey("--weird--name--")).toBe("WEIRD_NAME");
	});
});

describe("arg building", () => {
	// Model/thinking flags exactly as the spawn path pushes them: an undefined
	// value means the flag is omitted and the child inherits the session.
	const buildArgs = (r: { model?: string; thinking?: string }) => {
		const args: string[] = [];
		if (r.model) args.push("--model", r.model);
		if (r.thinking) args.push("--thinking", r.thinking);
		return args;
	};

	it("passes no --model when inheriting", () => {
		expect(buildArgs(resolveModel(A, {}, {}))).not.toContain("--model");
	});

	it("passes the virtual foreman/hybrid session model through unchanged", () => {
		expect(buildArgs(resolveModel(A, {}, { model: "foreman/hybrid" })).join(" ")).toBe(
			"--model foreman/hybrid --thinking medium",
		);
	});
});

describe("tier resolution over a discovered roster", () => {
	let root: string;
	let prevAgentDir: string | undefined;
	let packageAgentsDir: string;

	const write = (dir: string, file: string, text: string) => {
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	};

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-policy-test-"));
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
		fs.mkdirSync(path.join(root, "agent", "agents"), { recursive: true });
		fs.mkdirSync(path.join(root, "project"), { recursive: true });

		packageAgentsDir = path.join(root, "package", "agents");
		write(
			packageAgentsDir,
			"strong.md",
			"---\nname: roster-strong\ndescription: d\ntier: strong\nthinking: high\n---\nbody\n",
		);
		write(
			packageAgentsDir,
			"mid.md",
			"---\nname: roster-mid\ndescription: d\ntier: mid\nthinking: medium\n---\nbody\n",
		);
		write(
			packageAgentsDir,
			"cheap.md",
			"---\nname: roster-cheap\ndescription: d\ntier: cheap\nthinking: low\n---\nbody\n",
		);
		write(packageAgentsDir, "bare.md", "---\nname: roster-bare\ndescription: d\n---\nbody\n");
	});

	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});

	const roster = () =>
		discoverAgents(path.join(root, "project"), "user", { packageAgentsDir }).agents.filter(
			(a) => a.source === "package",
		);

	it("parses tier/thinking from frontmatter", () => {
		const by = (n: string) => roster().find((a) => a.name === n);
		expect(by("roster-strong")?.tier).toBe("strong");
		expect(by("roster-strong")?.thinking).toBe("high");
		expect(by("roster-mid")?.tier).toBe("mid");
		expect(by("roster-cheap")?.thinking).toBe("low");
		expect(by("roster-bare")?.tier).toBeUndefined();
	});

	it("FOREMAN_MODEL_STRONG changes only the strong-tier agent", () => {
		const env = { FOREMAN_MODEL_STRONG: "p/s" };
		const session = { model: "S" };
		for (const agent of roster()) {
			expect(resolveModel(agent, env, session).model === "p/s").toBe(agent.tier === "strong");
		}
	});

	it("ships no model ids: every roster entry resolves from env or the session", () => {
		for (const agent of roster()) {
			expect(agent.model).toBeUndefined();
			expect(resolveModel(agent, {}, { model: "foreman/hybrid" }).model).toBe("foreman/hybrid");
		}
	});

	it("a per-role env overrides the tier for that role only", () => {
		const env = { FOREMAN_MODEL_STRONG: "p/s", FOREMAN_MODEL_ROSTER_STRONG: "p/role" };
		const session = { model: "S" };
		const by = (n: string) => roster().find((a) => a.name === n)!;
		expect(resolveModel(by("roster-strong"), env, session).model).toBe("p/role");
		expect(resolveModel(by("roster-mid"), env, session).model).toBe("S");
	});
});
