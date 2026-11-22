/**
 * Lifecycle integration tests for the subagent tools.
 *
 * `index.test.ts` injects a fake {@link HerdrRunner}, which proves the argv
 * herdr.ts *would* build. This file proves the same lifecycle against a real
 * process: `HERDR_BIN_PATH` points at `test/fake-herdr.mjs`, so the production
 * runner (`spawnSync`/`execFile`), herdr's JSON envelopes and its exit codes are
 * all exercised, and the child's own extension (`child.ts`) is loaded in-process
 * to drive the `ask_question` half of the round trip.
 *
 * What is covered end to end:
 *
 * 1. spawn → `pane split` → `pane run` of the launch script → the child's
 *    completion sentinel in the pane's output → the summary is steered into the
 *    parent as a `subagent_result` message → `pane close`.
 * 2. `ask_question` writes `${session}.ask` and reports `blocked` to herdr →
 *    the parent's watcher delivers a `subagent_question` → `subagent_message`
 *    types the reply into the child's pane.
 * 3. session shutdown aborts the watcher, closes the pane and reports the run
 *    as cancelled.
 * 4. the fake itself answers every command `herdr.ts` builds with the envelope
 *    `herdr.ts` parses.
 *
 * The fake never executes the launch script: a `pane run` is recorded, and the
 * test simulates the child by appending to the pane's output in the fake's
 * state file. That is the one place this harness and real herdr can drift — see
 * `test/README.md`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import childExtension from "./child.ts";
import {
	SENTINEL_PATTERN,
	agentGetArgs,
	closeArgs,
	defaultHerdrRunner,
	paneListArgs,
	parseAgentStatus,
	parseHerdrEnvelope,
	parseMatchedLine,
	parsePaneId,
	parsePaneState,
	parseScreenText,
	readArgs,
	runArgs,
	sendEnterArgs,
	sendTextArgs,
	sentinelExitCode,
	splitArgs,
	waitOutputArgs,
} from "./herdr.ts";

const PARENT_PANE = "w1:p1";
const PARENT_SESSION_ID = "parent-session-id";
const CHILD_NAME = "fixture-worker";

const FAKE_HERDR = fileURLToPath(new URL("../../test/fake-herdr.mjs", import.meta.url));

const WORKER_AGENT = `---
name: fixture-worker
description: A worker used by the lifecycle tests.
tools: read, grep, bash
tier: mid
thinking: medium
---

You are the fixture worker. Do the task.
`;

type Handler = (event: any, ctx: any) => unknown;

interface FakePi {
	api: Record<string, unknown>;
	tools: Map<string, any>;
	handlers: Map<string, Handler[]>;
	sent: Array<{ message: any; options?: any }>;
}

function makePi(): FakePi {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ message: any; options?: any }> = [];

	return {
		tools,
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
			registerMessageRenderer() {},
			registerCommand() {},
			registerShortcut() {},
			getAllTools() {
				return [];
			},
			sendMessage(message: any, options?: any) {
				sent.push({ message, options });
			},
		},
	};
}

interface FakeCtxOptions {
	cwd: string;
	sessionDir: string;
	sessionId?: string;
	sessionFile?: string;
}

/** A parent extension context. `hasUI` is false, so the widget stays out of the way. */
function makeCtx(options: FakeCtxOptions) {
	const sessionFile = options.sessionFile ?? path.join(options.cwd, "parent-session.jsonl");
	return {
		cwd: options.cwd,
		hasUI: false,
		model: undefined,
		thinkingLevel: undefined,
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => options.sessionId ?? PARENT_SESSION_ID,
			getSessionDir: () => options.sessionDir,
		},
	};
}

// ── Fake herdr state ──

interface RecordedCall {
	argv: string[];
	cwd: string;
	time: string;
}

interface FakePane {
	pane_id: string;
	label: string;
	agent: string | null;
	agent_status: string;
	reported_by?: string | null;
	cwd: string;
	output: string[];
	input: string;
	last_command: string | null;
}

interface FakeState {
	nextPane: number;
	panes: Record<string, FakePane>;
}

function readFakeState(): FakeState {
	return JSON.parse(fs.readFileSync(stateFile, "utf8")) as FakeState;
}

function updateFakeState(mutate: (state: FakeState) => void): void {
	const state = readFakeState();
	mutate(state);
	fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

/** What a child's terminal would print. This is how a test "runs" the child. */
function appendOutput(paneId: string, ...lines: string[]): void {
	updateFakeState((state) => {
		const pane = state.panes[paneId];
		if (!pane) throw new Error(`no such fake pane: ${paneId}`);
		pane.output.push(...lines);
	});
}

/** Every herdr invocation, in order. */
function recorded(): RecordedCall[] {
	if (!fs.existsSync(recordFile)) return [];
	return fs
		.readFileSync(recordFile, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as RecordedCall);
}

function findCall(predicate: (argv: string[]) => boolean): RecordedCall | undefined {
	return recorded().find((call) => predicate(call.argv));
}

/** The pane a spawn created, from the `pane run` that launched it. */
function spawnedPane(): string {
	const run = findCall((argv) => argv[0] === "pane" && argv[1] === "run");
	if (!run) throw new Error("no pane run recorded");
	return run.argv[2];
}

/** The launch script handed to `pane run` (`bash '<script>'`). */
function scriptFromRunCall(call: RecordedCall): string {
	const command = call.argv[3] ?? "";
	const match = command.match(/^bash '(.*)'$/);
	if (!match) throw new Error(`unexpected pane run argument: ${command}`);
	return match[1];
}

// ── Parent-side helpers ──

function registryPath(): string {
	return path.join(sessionDir, "artifacts", PARENT_SESSION_ID, "subagent-registry.json");
}

/** The session file the parent registered for a spawned subagent. */
function sessionFileFor(name: string): string {
	const registry = JSON.parse(fs.readFileSync(registryPath(), "utf8")) as Record<
		string,
		{ sessionFile: string }
	>;
	const entry = registry[name];
	if (!entry) throw new Error(`no registry entry for ${name}`);
	return entry.sessionFile;
}

/**
 * Write the transcript a finished child would have left behind, so the parent's
 * summary extraction has something real to read.
 */
function writeChildSession(sessionFile: string, summary: string): void {
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	const entries = [
		{ type: "session", id: "child-session-id", cwd },
		{
			type: "message",
			id: "child-msg-1",
			message: { role: "user", content: [{ type: "text", text: "the task" }] },
		},
		{
			type: "message",
			id: "child-msg-2",
			message: {
				role: "assistant",
				model: "local-qwen",
				content: [{ type: "text", text: summary }],
				stopReason: "stop",
				usage: { input: 120, output: 40, totalTokens: 160 },
			},
		},
	];
	fs.writeFileSync(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`condition not met within ${timeoutMs}ms`);
}

function messageOf(fake: FakePi, customType: string): { message: any; options?: any } | undefined {
	return fake.sent.find((entry) => entry.message.customType === customType);
}

// ── Environment ──

const SAVED_ENV = {
	HERDR_ENV: process.env.HERDR_ENV,
	HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	HERDR_BIN_PATH: process.env.HERDR_BIN_PATH,
	HERDR_FAKE_STATE: process.env.HERDR_FAKE_STATE,
	HERDR_FAKE_RECORD: process.env.HERDR_FAKE_RECORD,
	PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	PI_SUBAGENT_ALLOWED: process.env.PI_SUBAGENT_ALLOWED,
	PI_SUBAGENT_AGENT: process.env.PI_SUBAGENT_AGENT,
	PI_SUBAGENT_NAME: process.env.PI_SUBAGENT_NAME,
	PI_SUBAGENT_SESSION: process.env.PI_SUBAGENT_SESSION,
	PI_SUBAGENT_SURFACE: process.env.PI_SUBAGENT_SURFACE,
	PI_SUBAGENT_AUTO_EXIT: process.env.PI_SUBAGENT_AUTO_EXIT,
	PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
	PI_SUBAGENT_SHELL_READY_DELAY_MS: process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS,
};

let tmpRoot: string;
let agentDir: string;
let sessionDir: string;
let cwd: string;
let stateFile: string;
let recordFile: string;
let activeFake: FakePi | null = null;

function restoreEnv(): void {
	for (const [key, value] of Object.entries(SAVED_ENV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

beforeEach(() => {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-lifecycle-"));
	agentDir = path.join(tmpRoot, "agent");
	sessionDir = path.join(tmpRoot, "sessions");
	cwd = path.join(tmpRoot, "project");
	stateFile = path.join(tmpRoot, "herdr-state.json");
	recordFile = path.join(tmpRoot, "herdr-record.jsonl");

	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(sessionDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "agents", `${CHILD_NAME}.md`), WORKER_AGENT);

	// The fake is spawned as a binary, so it needs the exec bit (git carries it;
	// this keeps a checkout with a stripped mode working too).
	fs.chmodSync(FAKE_HERDR, 0o755);

	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = PARENT_PANE;
	process.env.HERDR_BIN_PATH = FAKE_HERDR;
	process.env.HERDR_FAKE_STATE = stateFile;
	process.env.HERDR_FAKE_RECORD = recordFile;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS = "0";
	delete process.env.PI_SUBAGENT_ALLOWED;
	delete process.env.PI_SUBAGENT_AGENT;
	delete process.env.PI_SUBAGENT_NAME;
	delete process.env.PI_SUBAGENT_SESSION;
	delete process.env.PI_SUBAGENT_SURFACE;
	delete process.env.PI_SUBAGENT_AUTO_EXIT;
	delete process.env.PI_SUBAGENT_DEPTH;
});

afterEach(() => {
	if (activeFake) shutdown(activeFake);
	activeFake = null;
	restoreEnv();
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function loadExtension() {
	const mod = await import("./index.ts");
	const fake = makePi();
	mod.default(fake.api as any);
	for (const handler of fake.handlers.get("session_start") ?? []) {
		handler({ type: "session_start" }, { hasUI: false });
	}
	activeFake = fake;
	return { mod, fake };
}

function shutdown(fake: FakePi): void {
	for (const handler of fake.handlers.get("session_shutdown") ?? []) handler({}, {});
}

/**
 * Load `child.ts` the way a child pi process would: env first (the parent sets
 * it on the launch line), then the extension's default export.
 */
function loadChild(options: { sessionFile: string; pane: string }): FakePi {
	process.env.PI_SUBAGENT_SESSION = options.sessionFile;
	process.env.PI_SUBAGENT_SURFACE = options.pane;
	process.env.PI_SUBAGENT_NAME = CHILD_NAME;
	process.env.PI_SUBAGENT_AGENT = CHILD_NAME;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";

	const fake = makePi();
	childExtension(fake.api as any);
	for (const handler of fake.handlers.get("session_start") ?? []) {
		handler({ type: "session_start" }, { hasUI: false });
	}
	return fake;
}

async function spawnWorker(fake: FakePi, ctx: ReturnType<typeof makeCtx>) {
	return fake.tools.get("subagent").execute(
		"call-spawn",
		{ agent: CHILD_NAME, task: "build the thing" },
		undefined,
		undefined,
		ctx,
	);
}

// ── Tests ──

describe("fake-herdr surface", () => {
	it("answers every command herdr.ts builds with the envelope herdr.ts parses", () => {
		// The `--record` flag is the per-invocation form of HERDR_FAKE_RECORD.
		const run = (argv: string[]) => defaultHerdrRunner.sync([...argv, "--record", recordFile]);

		const split = run(splitArgs("right", PARENT_PANE, { cwd: tmpRoot, ratio: 0.5 }));
		expect(split.ok).toBe(true);
		const pane = parsePaneId(split.stdout);
		expect(pane).toBe("w1:p2");

		// Directions fold onto right/down, and `--env` is accepted.
		const down = run(splitArgs("up", pane as string, { cwd: tmpRoot, env: { PI_SUBAGENT_DEPTH: "1" } }));
		expect(down.ok).toBe(true);
		expect(parsePaneId(down.stdout)).toBe("w1:p3");

		expect(run(runArgs(pane as string, "bash '/tmp/launch.sh'")).ok).toBe(true);
		expect(parseAgentStatus(run(agentGetArgs(pane as string)).stdout)).toBe("working");

		expect(run(sendTextArgs(pane as string, "use option B")).ok).toBe(true);
		expect(run(sendEnterArgs(pane as string)).ok).toBe(true);
		const screen = parseScreenText(run(readArgs(pane as string, 10)).stdout);
		expect(screen).toContain("$ bash '/tmp/launch.sh'");
		expect(screen).toContain("> use option B");

		// wait-output: a timeout is a failure herdr.ts reads as "not matched"…
		const timedOut = run(waitOutputArgs(pane as string, SENTINEL_PATTERN, 5, 50));
		expect(timedOut.ok).toBe(false);
		expect(parseMatchedLine(timedOut.stdout)).toBeUndefined();

		// …and output written while it waits is matched.
		appendOutput(pane as string, "__SUBAGENT_DONE_0__");
		const matched = run(waitOutputArgs(pane as string, SENTINEL_PATTERN, 5, 500));
		expect(matched.ok).toBe(true);
		expect(sentinelExitCode(parseMatchedLine(matched.stdout) ?? "")).toBe(0);

		expect(parsePaneState(run(paneListArgs()).stdout, pane as string)).toMatchObject({
			present: true,
			status: "working",
		});

		expect(run(["pane", "rename", pane as string, "worker"]).ok).toBe(true);
		expect(readFakeState().panes[pane as string].label).toBe("worker");

		expect(run(closeArgs(pane as string)).ok).toBe(true);
		expect(parsePaneState(run(paneListArgs()).stdout, pane as string).present).toBe(false);
		// Closing twice is an error, not a crash.
		expect(run(closeArgs(pane as string)).ok).toBe(false);

		// Garbage and unknown commands degrade, they do not throw.
		const unknown = run(["nonsense"]);
		expect(unknown.ok).toBe(false);
		expect(parseHerdrEnvelope(unknown.stdout)).toBeUndefined();
		expect(parsePaneId("not json at all")).toBeUndefined();

		// Every invocation landed in the record, with `--record` stripped.
		const calls = recorded();
		expect(calls.length).toBeGreaterThanOrEqual(12);
		expect(calls[0].argv.slice(0, 2)).toEqual(["pane", "split"]);
		expect(calls[0].argv).not.toContain("--record");
		expect(calls[0].cwd).toBe(process.cwd());
	});
});

describe("subagent lifecycle over the fake herdr CLI", () => {
	it("spawns a pane, runs the launch script and steers the sentinel's result back", async () => {
		const { mod, fake } = await loadExtension();
		const ctx = makeCtx({ cwd, sessionDir });

		const result = await spawnWorker(fake, ctx);
		expect(result.details.status).toBe("started");
		expect(result.details.name).toBe(CHILD_NAME);

		// The pane split off the parent's pane, not the user's focus.
		const split = findCall((argv) => argv[0] === "pane" && argv[1] === "split");
		expect(split?.argv.slice(2)).toEqual([
			PARENT_PANE,
			"--direction",
			"right",
			"--ratio",
			"0.5",
			"--no-focus",
			"--cwd",
			process.cwd(),
		]);

		// The launch script is what the child would have executed.
		const run = findCall((argv) => argv[0] === "pane" && argv[1] === "run");
		expect(run).toBeDefined();
		const pane = spawnedPane();
		expect(pane).toBe("w1:p2");
		const script = fs.readFileSync(scriptFromRunCall(run as RecordedCall), "utf8");
		expect(script).toContain("pi --session");
		expect(script).toContain("__SUBAGENT_DONE_");

		// The child finishes: its transcript gets a summary and its pane prints
		// the completion sentinel.
		writeChildSession(sessionFileFor(CHILD_NAME), "Built the thing and ran the tests.");
		appendOutput(pane, "__SUBAGENT_DONE_0__");

		await waitFor(() => messageOf(fake, "subagent_result") !== undefined);
		const delivered = messageOf(fake, "subagent_result") as { message: any; options?: any };
		expect(delivered.message.content).toContain("completed");
		expect(delivered.message.content).toContain("Built the thing and ran the tests.");
		expect(delivered.options).toMatchObject({ triggerTurn: true, deliverAs: "steer" });
		expect(delivered.message.details).toMatchObject({ name: CHILD_NAME, exitCode: 0 });

		// The pane is closed and the registry is empty again.
		expect(findCall((argv) => argv[0] === "pane" && argv[1] === "close" && argv[2] === pane)).toBeDefined();
		expect(mod.__test__.runningSubagents.size).toBe(0);

		shutdown(fake);
	}, 15000);

	it("round-trips an ask_question through subagent_message", async () => {
		const { mod, fake } = await loadExtension();
		const ctx = makeCtx({ cwd, sessionDir });
		await spawnWorker(fake, ctx);

		const pane = spawnedPane();
		const childSession = sessionFileFor(CHILD_NAME);
		writeChildSession(childSession, "Applied option B.");

		// The child parks on a question: `.ask` sidecar plus a herdr state report.
		const child = loadChild({ sessionFile: childSession, pane });
		await child.tools.get("ask_question").execute("call-ask", {
			question: "Which option should I take?",
		});

		expect(fs.existsSync(`${childSession}.ask`)).toBe(true);
		const report = findCall((argv) => argv[0] === "pane" && argv[1] === "report-agent");
		expect(report?.argv).toEqual([
			"pane",
			"report-agent",
			pane,
			"--source",
			"pi-setup",
			"--agent",
			CHILD_NAME,
			"--state",
			"blocked",
		]);
		expect(readFakeState().panes[pane].agent_status).toBe("blocked");

		// The parent's watcher delivers the question and consumes the sidecar.
		await waitFor(() => messageOf(fake, "subagent_question") !== undefined);
		const question = messageOf(fake, "subagent_question") as { message: any };
		expect(question.message.content).toContain("Which option should I take?");
		expect(fs.existsSync(`${childSession}.ask`)).toBe(false);
		expect(mod.__test__.runningSubagents.size).toBe(1);

		// The parent answers: the reply is typed into the child's live pane.
		const reply = await fake.tools.get("subagent_message").execute(
			"call-reply",
			{ name: CHILD_NAME, message: "Take option B." },
			undefined,
			undefined,
			ctx,
		);
		expect(reply.details.status).toBe("steered");

		const typed = recorded().filter((call) => call.argv[0] === "pane" && call.argv[1] === "send-text");
		expect(typed.at(-1)?.argv).toEqual(["pane", "send-text", pane, "Take option B."]);
		expect(
			findCall((argv) => argv[0] === "pane" && argv[1] === "send-keys" && argv[3] === "Enter"),
		).toBeDefined();

		// The child finishes after the answer.
		appendOutput(pane, "__SUBAGENT_DONE_0__");
		await waitFor(() => messageOf(fake, "subagent_result") !== undefined);
		expect(messageOf(fake, "subagent_result")?.message.content).toContain("Applied option B.");

		shutdown(fake);
	}, 15000);

	it("closes the pane and reports cancellation when the session shuts down", async () => {
		const { fake } = await loadExtension();
		const ctx = makeCtx({ cwd, sessionDir });
		await spawnWorker(fake, ctx);
		const pane = spawnedPane();

		shutdown(fake);

		await waitFor(() =>
			recorded().some((call) => call.argv[0] === "pane" && call.argv[1] === "close" && call.argv[2] === pane),
		);
		await waitFor(() => messageOf(fake, "subagent_result") !== undefined);
		const delivered = messageOf(fake, "subagent_result") as { message: any };
		expect(delivered.message.content).toContain("cancelled");
		expect(delivered.message.details.exitCode).toBe(1);
	}, 15000);
});
