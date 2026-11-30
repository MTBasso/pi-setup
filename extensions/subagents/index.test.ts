/**
 * Tests for the subagent tools (`extensions/subagents/index.ts`).
 *
 * A faked `ExtensionAPI`, a faked extension context and the injectable herdr
 * runner from `herdr.ts` stand in for a live pi session inside a herdr pane:
 * `pane split` answers with a pane id, `pane wait-output` answers with the
 * completion sentinel, so a spawn's whole lifecycle runs without herdr.
 *
 * The loadout is asserted by parsing the launch script the extension hands to
 * `pane run` — that script is the exact command line the child gets, so
 * `--tools`, `-e`, `--model`, `--append-system-prompt` and the `PI_SUBAGENT_*`
 * env prefix are checked as argv, not as strings inside the implementation.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "shell-quote";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HerdrExec, type HerdrRunner, setHerdrRunner } from "./herdr.ts";

const PANE = "w1:p1";
const CHILD_PANE = "w1:p2";
const SENTINEL = "__SUBAGENT_DONE_0__";

const WORKER_AGENT = `---
name: fixture-worker
description: A worker used by the tests.
tools: read, grep, bash
tier: mid
thinking: medium
---

You are the fixture worker. Do the task.
`;

const OTHER_AGENT = `---
name: fixture-other
description: Another fixture agent.
tools: read
tier: cheap
---

You are another fixture.
`;

const LEAD_AGENT = `---
name: fixture-lead
description: A fixture agent allowed to spawn other agents.
tools: read, bash
tier: strong
subagent_agents: fixture-worker, fixture-other
---

You lead the fixture crew.
`;

function ok(stdout: string): HerdrExec {
	return { ok: true, code: 0, stdout, stderr: "" };
}

function envelope(result: unknown): string {
	return JSON.stringify({ id: "cli:test", result });
}

interface FakeHerdr {
	runner: HerdrRunner;
	syncCalls: string[][];
	asyncCalls: string[][];
}

function makeHerdr(): FakeHerdr {
	const syncCalls: string[][] = [];
	const asyncCalls: string[][] = [];
	return {
		syncCalls,
		asyncCalls,
		runner: {
			sync(argv) {
				syncCalls.push([...argv]);
				if (argv[0] === "tab" && argv[1] === "create") {
					return ok(envelope({ type: "tab_created", root_pane: { pane_id: CHILD_PANE } }));
				}
				if (argv[0] === "pane" && argv[1] === "split") {
					return ok(envelope({ type: "pane_info", pane: { pane_id: CHILD_PANE } }));
				}
				return ok(envelope({}));
			},
			async async(argv) {
				asyncCalls.push([...argv]);
				if (argv[0] === "pane" && argv[1] === "wait-output") {
					return ok(envelope({ type: "output_matched", matched_line: SENTINEL }));
				}
				return ok(envelope({ type: "pane_list", panes: [{ pane_id: CHILD_PANE, agent_status: "idle" }] }));
			},
		},
	};
}

type Handler = (event: any, ctx: any) => unknown;

interface FakePi {
	api: Record<string, unknown>;
	tools: Map<string, any>;
	renderers: Map<string, any>;
	handlers: Map<string, Handler[]>;
	sent: Array<{ message: any; options?: any }>;
}

function makePi(): FakePi {
	const tools = new Map<string, any>();
	const renderers = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ message: any; options?: any }> = [];

	return {
		tools,
		renderers,
		handlers,
		sent,
		api: {
			on(event: string, handler: Handler) {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool(tool: any) {
				tools.set(tool.name, tool);
			},
			registerMessageRenderer(type: string, renderer: any) {
				renderers.set(type, renderer);
			},
			registerCommand() {},
			registerShortcut() {},
			sendMessage(message: any, options?: any) {
				sent.push({ message, options });
			},
		},
	};
}

interface CtxOptions {
	cwd: string;
	sessionDir: string;
	sessionId?: string;
	sessionFile?: string;
	model?: { provider: string; id: string } | undefined;
	thinkingLevel?: string;
}

function makeCtx(options: CtxOptions) {
	const sessionFile = options.sessionFile ?? path.join(options.cwd, "parent-session.jsonl");
	return {
		cwd: options.cwd,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => options.sessionId ?? "parent-session-id",
			getSessionDir: () => options.sessionDir,
		},
	};
}

/** Read the launch script out of the `pane run` call that handed it to herdr. */
function scriptFromRunCall(call: string[]): string {
	const command = call[3] ?? "";
	const match = command.match(/^bash '(.*)'$/);
	if (!match) throw new Error(`unexpected pane run argument: ${command}`);
	return match[1];
}

/** The `pi …` argv of a launch script, minus the trailing sentinel echo. */
function piArgv(script: string): string[] {
	const line = script.split("\n").find((candidate) => candidate.includes("pi --session"));
	if (!line) throw new Error("no pi command in launch script");
	const from = line.slice(line.indexOf("pi --session")).replace(/; echo .*$/, "");
	return (parse(from) as Array<string | { op?: string }>).filter(
		(token): token is string => typeof token === "string",
	);
}

function optionValue(argv: string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	return index === -1 ? undefined : argv[index + 1];
}

function extensionPaths(argv: string[]): string[] {
	const paths: string[] = [];
	for (let i = 0; i < argv.length - 1; i++) {
		if (argv[i] === "-e") paths.push(argv[i + 1]);
	}
	return paths;
}

function textOf(result: any): string {
	return result?.content?.[0]?.text ?? "";
}

const SAVED_ENV = {
	HERDR_ENV: process.env.HERDR_ENV,
	HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	HERDR_BIN_PATH: process.env.HERDR_BIN_PATH,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_SUBAGENT_ALLOWED: process.env.PI_SUBAGENT_ALLOWED,
	PI_SUBAGENT_AGENT: process.env.PI_SUBAGENT_AGENT,
	PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
	PI_SUBAGENT_SHELL_READY_DELAY_MS: process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS,
	// lib/model-policy's resolveModel() reads these straight off process.env, so a
	// real host's tier routing (e.g. FOREMAN_MODEL_MID=llama.cpp/...) silently
	// outranks a test's mocked session model unless cleared here too.
	FOREMAN_MODEL_STRONG: process.env.FOREMAN_MODEL_STRONG,
	FOREMAN_MODEL_MID: process.env.FOREMAN_MODEL_MID,
	FOREMAN_MODEL_CHEAP: process.env.FOREMAN_MODEL_CHEAP,
};

let tmpRoot: string;
let agentDir: string;
let sessionDir: string;
let cwd: string;

function restoreEnv(): void {
	for (const [key, value] of Object.entries(SAVED_ENV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(() => {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-subagents-"));
	agentDir = path.join(tmpRoot, "agent");
	sessionDir = path.join(tmpRoot, "sessions");
	cwd = path.join(tmpRoot, "project");
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(sessionDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "agents", "fixture-worker.md"), WORKER_AGENT);
	fs.writeFileSync(path.join(agentDir, "agents", "fixture-other.md"), OTHER_AGENT);
	fs.writeFileSync(path.join(agentDir, "agents", "fixture-lead.md"), LEAD_AGENT);

	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = PANE;
	// A path that exists, so herdr counts as resolvable without a real binary.
	process.env.HERDR_BIN_PATH = process.execPath;
	process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";
	delete process.env.FOREMAN_MODEL_STRONG;
	delete process.env.FOREMAN_MODEL_MID;
	delete process.env.FOREMAN_MODEL_CHEAP;
	delete process.env.PI_SUBAGENT_ALLOWED;
	delete process.env.PI_SUBAGENT_AGENT;
	delete process.env.PI_SUBAGENT_DEPTH;
});

afterEach(() => {
	setHerdrRunner(null);
	restoreEnv();
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function loadExtension() {
	const mod = await import("./index.ts");
	const fake = makePi();
	mod.default(fake.api as any);
	// pi fires session_start before any tool runs; the extension uses it to install
	// a fresh poll-abort controller (a prior session's shutdown aborts the old one).
	for (const handler of fake.handlers.get("session_start") ?? []) {
		handler({ type: "session_start" }, { hasUI: false });
	}
	return { mod, fake };
}

/** Let the fire-and-forget watcher finish (its first poll tick answers at once). */
async function settleWatcher(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 50));
}

function shutdown(fake: FakePi): void {
	for (const handler of fake.handlers.get("session_shutdown") ?? []) handler({}, {});
}

describe("subagent spawn", () => {
	it("writes a loadout snapshot and a --tools allowlist matching the agent's tools", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { mod, fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir, model: { provider: "anthropic", id: "claude-sonnet-4-5" } });
		const result = await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "build the thing",
		}, undefined, undefined, ctx as any);

		expect(result.details.status).toBe("started");
		expect(result.details.name).toBe("fixture-worker");

		const runCall = herdr.syncCalls.find((call) => call[0] === "pane" && call[1] === "run");
		expect(runCall).toBeDefined();
		const script = fs.readFileSync(scriptFromRunCall(runCall as string[]), "utf8");
		const argv = piArgv(script);

		// The agent's tools plus the child control tool, nothing else.
		expect(optionValue(argv, "--tools")).toBe("read,grep,bash,ask_question");
		expect(argv).toContain("--no-extensions");
		// Model + thinking resolved through lib/model-policy (session model here).
		expect(optionValue(argv, "--model")).toBe("anthropic/claude-sonnet-4-5:medium");

		// Identity is the agent body, appended to the system prompt.
		const spPath = optionValue(argv, "--append-system-prompt");
		expect(spPath).toBeDefined();
		expect(fs.readFileSync(spPath as string, "utf8")).toContain("You are the fixture worker.");

		// This agent is not granted spawning, so the only extension the child gets
		// is the child-side one; its tools are all built-in.
		const exts = extensionPaths(argv);
		expect(exts.some((p) => p.endsWith("child.ts"))).toBe(true);
		expect(exts.some((p) => p.endsWith("index.ts"))).toBe(false);

		// Depth and auto-exit reach the child's environment.
		expect(script).toContain("PI_SUBAGENT_DEPTH=1");
		expect(script).toContain("PI_SUBAGENT_AUTO_EXIT=1");
		expect(script).toContain(`PI_SUBAGENT_AGENT='fixture-worker'`);

		// The loadout sidecar is what makes a later resume safe.
		const sessionFile = optionValue(argv, "--session") as string;
		const loadout = JSON.parse(fs.readFileSync(`${sessionFile}.loadout.json`, "utf8"));
		expect(loadout).toMatchObject({
			agent: "fixture-worker",
			toolAllowlist: "read,grep,bash,ask_question",
			model: "anthropic/claude-sonnet-4-5",
			thinking: "medium",
			systemPromptMode: "append",
			autoExit: true,
		});
		expect(loadout.identity).toContain("You are the fixture worker.");

		// Name → session registry, written at launch so resume survives a restart.
		const registry = JSON.parse(
			fs.readFileSync(
				path.join(sessionDir, "artifacts", "parent-session-id", "subagent-registry.json"),
				"utf8",
			),
		);
		expect(registry["fixture-worker"].sessionFile).toBe(sessionFile);

		// The result arrives as a steered message once the watcher settles.
		await settleWatcher();
		const delivered = fake.sent.find((entry) => entry.message.customType === "subagent_result");
		expect(delivered?.message.content).toContain('Sub-agent "fixture-worker"');
		expect(delivered?.options).toMatchObject({ triggerTurn: true, deliverAs: "steer" });

		expect(mod.__test__.runningSubagents.size).toBe(0);
		shutdown(fake);
	});

	it("passes no --model when nothing resolves one", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "build the thing",
		}, undefined, undefined, ctx as any);

		const runCall = herdr.syncCalls.find((call) => call[0] === "pane" && call[1] === "run");
		const argv = piArgv(fs.readFileSync(scriptFromRunCall(runCall as string[]), "utf8"));
		expect(argv).not.toContain("--model");
		shutdown(fake);
	});

	it("grants the spawning toolset only to agents that declare subagent_agents", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-lead",
			task: "delegate the work",
		}, undefined, undefined, ctx as any);

		const runCall = herdr.syncCalls.find((call) => call[0] === "pane" && call[1] === "run");
		const script = fs.readFileSync(scriptFromRunCall(runCall as string[]), "utf8");
		const argv = piArgv(script);

		expect(optionValue(argv, "--tools")).toBe(
			"read,bash,subagent,subagent_message,subagents_list,ask_question",
		);
		// This extension is loaded into the child so the spawning tools exist.
		expect(extensionPaths(argv).some((p) => p.endsWith("index.ts"))).toBe(true);
		// ...and the child may only spawn the agents its frontmatter lists.
		expect(script).toContain("PI_SUBAGENT_ALLOWED='fixture-worker,fixture-other'");
		shutdown(fake);
	});

	it("refuses an unknown agent as a tool error and never opens a pane", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent").execute("call-1", {
			agent: "does-not-exist",
			task: "nope",
		}, undefined, undefined, ctx as any);

		expect(result.details.error).toBe("unknown agent");
		expect(textOf(result)).toContain("not a known agent");
		expect(herdr.syncCalls.some((call) => call[0] === "pane" && call[1] === "split")).toBe(false);
		shutdown(fake);
	});

	it("reports a tool error instead of crashing when herdr is unavailable", async () => {
		delete process.env.HERDR_ENV;
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "nope",
		}, undefined, undefined, ctx as any);

		expect(result.details.error).toBe("herdr not available");
		expect(textOf(result)).toContain("herdr");
		shutdown(fake);
	});

	it("blocks an agent from spawning another copy of itself", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();
		process.env.PI_SUBAGENT_AGENT = "fixture-worker";

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "recursive",
		}, undefined, undefined, ctx as any);

		expect(result.details.error).toBe("self-spawn blocked");
		expect(herdr.syncCalls.length).toBe(0);
		shutdown(fake);
	});
});

describe("subagent_message", () => {
	it("rebuilds the same sandbox argv when resuming a finished subagent", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir, model: { provider: "anthropic", id: "claude-sonnet-4-5" } });
		await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "build the thing",
		}, undefined, undefined, ctx as any);
		await settleWatcher();

		const spawnRun = herdr.syncCalls.filter((call) => call[0] === "pane" && call[1] === "run")[0];
		const spawnArgv = piArgv(fs.readFileSync(scriptFromRunCall(spawnRun), "utf8"));

		// The child writes its own session file in a real run; the resume guard
		// refuses a registered name whose transcript is gone.
		const childSessionFile = optionValue(spawnArgv, "--session") as string;
		fs.writeFileSync(
			childSessionFile,
			JSON.stringify({ type: "session", version: 3, id: "child-session-id", cwd }) + "\n",
		);

		const resumed = await fake.tools.get("subagent_message").execute("call-2", {
			name: "fixture-worker",
			message: "follow up on it",
		}, undefined, undefined, ctx as any);
		expect(resumed.details.status).toBe("started");

		const runs = herdr.syncCalls.filter((call) => call[0] === "pane" && call[1] === "run");
		expect(runs.length).toBe(2);
		const resumeScript = fs.readFileSync(scriptFromRunCall(runs[1]), "utf8");
		const resumeArgv = piArgv(resumeScript);

		// Same session, same sandbox: model, tools, extension whitelist.
		expect(optionValue(resumeArgv, "--session")).toBe(optionValue(spawnArgv, "--session"));
		expect(optionValue(resumeArgv, "--model")).toBe(optionValue(spawnArgv, "--model"));
		expect(optionValue(resumeArgv, "--tools")).toBe(optionValue(spawnArgv, "--tools"));
		expect(resumeArgv).toContain("--no-extensions");
		expect(extensionPaths(resumeArgv)).toEqual(extensionPaths(spawnArgv));
		expect(optionValue(resumeArgv, "--append-system-prompt")).toBeDefined();

		// The follow-up message is handed over as an @file positional.
		const positional = resumeArgv.filter((token) => token.startsWith("@"));
		expect(positional.length).toBe(1);
		expect(fs.readFileSync(positional[0].slice(1), "utf8")).toBe("follow up on it");

		// Depth and auto-exit are replayed on resume too.
		expect(resumeScript).toContain("PI_SUBAGENT_DEPTH=1");
		expect(resumeScript).toContain("PI_SUBAGENT_AUTO_EXIT=1");

		await settleWatcher();
		shutdown(fake);
	});

	it("steers a running subagent instead of resuming it", async () => {
		const herdr = makeHerdr();
		// A wait-output that never matches keeps the child "running".
		herdr.runner.async = async (argv) => {
			herdr.asyncCalls.push([...argv]);
			if (argv[0] === "pane" && argv[1] === "wait-output") {
				return ok(envelope({ type: "output_matched" }));
			}
			return ok(envelope({ type: "pane_list", panes: [{ pane_id: CHILD_PANE, agent_status: "working" }] }));
		};
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-worker",
			task: "long job",
		}, undefined, undefined, ctx as any);

		const steered = await fake.tools.get("subagent_message").execute("call-2", {
			name: "fixture-worker",
			message: "line one\nline two",
		}, undefined, undefined, ctx as any);

		expect(steered.details.status).toBe("steered");
		const sendText = herdr.syncCalls.find((call) => call[0] === "pane" && call[1] === "send-text");
		// Newlines are flattened: each one would submit a separate turn.
		expect(sendText?.[3]).toBe("line one line two");

		shutdown(fake);
	});

	it("refuses a name that was never spawned in this session", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent_message").execute("call-1", {
			name: "ghost",
			message: "hello?",
		}, undefined, undefined, ctx as any);

		expect(textOf(result)).toContain('No subagent named "ghost"');
		expect(herdr.syncCalls.length).toBe(0);
		shutdown(fake);
	});

	it("refuses to resume a session with no loadout snapshot", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { fake } = await loadExtension();

		// A registry entry pointing at a session file that predates sandboxing.
		const artifactDir = path.join(sessionDir, "artifacts", "parent-session-id");
		fs.mkdirSync(artifactDir, { recursive: true });
		const sessionFile = path.join(sessionDir, "old-session.jsonl");
		fs.writeFileSync(sessionFile, "");
		fs.writeFileSync(
			path.join(artifactDir, "subagent-registry.json"),
			JSON.stringify({ legacy: { sessionFile, sessionId: null } }),
		);

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent_message").execute("call-1", {
			name: "legacy",
			message: "carry on",
		}, undefined, undefined, ctx as any);

		expect(textOf(result)).toContain("Cannot safely resume");
		expect(herdr.syncCalls.length).toBe(0);
		shutdown(fake);
	});
});

describe("subagents_list", () => {
	it("lists the discoverable agents with their tier", async () => {
		const { fake } = await loadExtension();

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagents_list").execute("call-1", {}, undefined, undefined, ctx as any);

		const text = textOf(result);
		expect(text).toContain("fixture-worker");
		expect(text).toContain("[mid]");
		expect(text).toContain("fixture-other");
		shutdown(fake);
	});

	it("shows only permitted agents under PI_SUBAGENT_ALLOWED", async () => {
		// The allowlist is read when the module loads, so this needs a fresh one.
		vi.resetModules();
		process.env.PI_SUBAGENT_ALLOWED = "fixture-worker";

		const { fake } = await loadExtension();
		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagents_list").execute("call-1", {}, undefined, undefined, ctx as any);

		const names = (result.details.agents as Array<{ name: string }>).map((agent) => agent.name);
		expect(names).toEqual(["fixture-worker"]);
		shutdown(fake);
	});

	it("refuses to spawn an agent outside the allowlist", async () => {
		vi.resetModules();
		process.env.PI_SUBAGENT_ALLOWED = "fixture-worker";

		const herdr = makeHerdr();
		const { fake } = await loadExtension();
		const { setHerdrRunner: setFreshRunner } = await import("./herdr.ts");
		setFreshRunner(herdr.runner);

		const ctx = makeCtx({ cwd, sessionDir });
		const result = await fake.tools.get("subagent").execute("call-1", {
			agent: "fixture-other",
			task: "nope",
		}, undefined, undefined, ctx as any);

		expect(result.details.error).toBe("agent not in allowlist");
		expect(herdr.syncCalls.length).toBe(0);
		shutdown(fake);
	});
});

describe("widget and formatting helpers", () => {
	it("renders one row per running subagent, truncating to the width", async () => {
		const { mod } = await loadExtension();
		const agents = [
			{ id: "a", name: "worker", agent: "backend-dev", surface: PANE, startTime: 0, task: "", sessionFile: "" },
			{ id: "b", name: "scout", agent: "codebase-auditor", surface: PANE, startTime: 0, task: "", sessionFile: "" },
		];

		const lines = mod.__test__.renderSubagentWidgetLines(agents as any, 40, 65_000);
		expect(lines).toHaveLength(4);
		expect(lines[0]).toContain("Subagents");
		expect(lines[0]).toContain("2 running");
		expect(lines[1]).toContain("worker");
		expect(lines[1]).toContain("01:05");
		expect(lines[3]).toContain("╰");
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
	});

	it("keeps unique default names across running and finished subagents", async () => {
		const { mod } = await loadExtension();
		expect(mod.__test__.uniqueRunningName("worker")).toBe("worker");
		expect(mod.__test__.uniqueRunningName("worker", new Set(["worker"]))).toBe("worker-2");
		expect(mod.__test__.uniqueRunningName("worker", new Set(["worker", "worker-2"]))).toBe("worker-3");
	});
});
