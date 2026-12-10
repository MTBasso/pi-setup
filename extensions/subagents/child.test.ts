/**
 * Tests for the child-side extension (`extensions/subagents/child.ts`).
 *
 * A faked `ExtensionAPI`, a faked extension context and the injectable herdr
 * runner from `herdr.ts` stand in for a child pi session inside a herdr pane.
 * The extension's own state machine is driven by firing the same events pi
 * fires (`session_start`, `agent_start`, `ask_question`, `agent_end`,
 * `agent_settled`), so what is asserted is the child's behaviour — the `.ask`
 * signal it writes, when it refuses to shut down, and the exact `herdr pane
 * report-agent` argv — not strings inside the implementation.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import childExtension, {
	REPORT_SOURCE,
	WIDGET_KEY,
	findLatestAssistantError,
	reportAgentArgs,
	reportPaneId,
	runningChildrenCount,
	shouldAutoExitOnAgentEnd,
	shouldMarkUserTookOver,
} from "./child.ts";
import { type HerdrExec, type HerdrRunner, setHerdrRunner } from "./herdr.ts";

const SURFACE = "w1:p7";
const CHILD_NAME = "fixture-worker";
const CHILD_AGENT = "fixture-worker";

type Handler = (event: any, ctx: any) => unknown;

interface FakePi {
	api: Record<string, unknown>;
	tools: Map<string, any>;
	shortcuts: Map<string, { handler: (ctx: any) => void }>;
	handlers: Map<string, Handler[]>;
}

function makePi(toolNames: string[] = ["ask_question", "bash", "read"]): FakePi {
	const tools = new Map<string, any>();
	const shortcuts = new Map<string, { handler: (ctx: any) => void }>();
	const handlers = new Map<string, Handler[]>();

	return {
		tools,
		shortcuts,
		handlers,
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
			registerShortcut(shortcut: string, options: { handler: (ctx: any) => void }) {
				shortcuts.set(shortcut, options);
			},
			getAllTools() {
				return toolNames.map((name) => ({ name }));
			},
			registerCommand() {},
			sendMessage() {},
		},
	};
}

interface FakeCtx {
	ctx: any;
	widgets: Array<{ key: string; content: any; options?: any }>;
	overlays: Array<{ content: any; options: any }>;
	shutdowns: number;
}

/** A context whose only interesting surface is the widget slot and shutdown. */
function makeCtx(hasUI = true): FakeCtx {
	const widgets: Array<{ key: string; content: any; options?: any }> = [];
	const overlays: Array<{ content: any; options: any }> = [];
	const state: FakeCtx = { ctx: undefined, widgets, overlays, shutdowns: 0 };
	state.ctx = {
		hasUI,
		mode: "tui",
		cwd: process.cwd(),
		ui: {
			setWidget(key: string, content: any, options?: any) {
				widgets.push({ key, content, options });
			},
			custom(content: any, options: any) {
				overlays.push({ content, options });
				return new Promise(() => {});
			},
		},
		shutdown() {
			state.shutdowns += 1;
		},
	};
	return state;
}

/** Render a widget factory the way pi would, with a pass-through theme. */
function renderWidget(factory: (tui: any, theme: any) => { render(width: number): string[] }): string {
	const theme = {
		bg: (_name: string, text: string) => text,
		fg: (_name: string, text: string) => text,
		bold: (text: string) => text,
	};
	return factory({ requestRender() {} }, theme).render(60).join("\n");
}

interface FakeHerdr {
	runner: HerdrRunner;
	calls: string[][];
}

function makeHerdr(options?: { fail?: boolean; throw?: boolean }): FakeHerdr {
	const calls: string[][] = [];
	const answer = (): HerdrExec => {
		if (options?.throw) throw new Error("herdr exploded");
		return { ok: !options?.fail, code: options?.fail ? 1 : 0, stdout: "{}", stderr: options?.fail ? "boom" : "" };
	};
	return {
		calls,
		runner: {
			sync(argv) {
				calls.push([...argv]);
				return answer();
			},
			async async(argv) {
				calls.push([...argv]);
				return answer();
			},
		},
	};
}

const SAVED_ENV = {
	HERDR_ENV: process.env.HERDR_ENV,
	HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	PI_SUBAGENT_SESSION: process.env.PI_SUBAGENT_SESSION,
	PI_SUBAGENT_NAME: process.env.PI_SUBAGENT_NAME,
	PI_SUBAGENT_AGENT: process.env.PI_SUBAGENT_AGENT,
	PI_SUBAGENT_SURFACE: process.env.PI_SUBAGENT_SURFACE,
	PI_SUBAGENT_AUTO_EXIT: process.env.PI_SUBAGENT_AUTO_EXIT,
	PI_SUBAGENT_TASK: process.env.PI_SUBAGENT_TASK,
};

const RUNNING_CHILDREN_KEY = Symbol.for("pi-subagents/running-children-count");

let tmpRoot: string;
let sessionFile: string;

function restoreEnv(): void {
	for (const [key, value] of Object.entries(SAVED_ENV)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/** Load the extension the way pi does: once, with a fresh closure per call. */
function load(toolNames?: string[]): { pi: FakePi; ctx: FakeCtx } {
	const pi = makePi(toolNames);
	childExtension(pi.api as any);
	const ctx = makeCtx();
	for (const handler of pi.handlers.get("session_start") ?? []) {
		handler({ type: "session_start" }, ctx.ctx);
	}
	return { pi, ctx };
}

function fire(pi: FakePi, event: string, payload: any = {}, ctx?: any): void {
	for (const handler of pi.handlers.get(event) ?? []) {
		handler({ type: event, ...payload }, ctx);
	}
}

function askFile(): string {
	return `${sessionFile}.ask`;
}

function exitFile(): string {
	return `${sessionFile}.exit`;
}

/** Simulate the parent's delivery: read the signal, then consume it. */
function deliverAsk(): any {
	const payload = JSON.parse(fs.readFileSync(askFile(), "utf8"));
	fs.rmSync(askFile(), { force: true });
	return payload;
}

beforeEach(() => {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-child-"));
	sessionFile = path.join(tmpRoot, "child-session.jsonl");

	process.env.PI_SUBAGENT_SESSION = sessionFile;
	process.env.PI_SUBAGENT_NAME = CHILD_NAME;
	process.env.PI_SUBAGENT_AGENT = CHILD_AGENT;
	process.env.PI_SUBAGENT_SURFACE = SURFACE;
	process.env.PI_SUBAGENT_AUTO_EXIT = "1";
	process.env.HERDR_ENV = "1";
	delete process.env.HERDR_PANE_ID;
	delete (globalThis as any)[RUNNING_CHILDREN_KEY];
});

afterEach(() => {
	setHerdrRunner(null);
	delete (globalThis as any)[RUNNING_CHILDREN_KEY];
	restoreEnv();
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("ask_question", () => {
	it("writes the .ask signal the parent's watcher consumes", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi } = load();

		const result = await pi.tools.get("ask_question").execute("call-1", {
			question: "Which branch should I merge into?",
		});

		expect(JSON.parse(fs.readFileSync(askFile(), "utf8"))).toEqual({
			name: CHILD_NAME,
			agent: CHILD_AGENT,
			question: "Which branch should I merge into?",
		});
		expect(result.details).toEqual({ question: "Which branch should I merge into?" });
		expect(result.content[0].text).toContain("wait");
	});

	it("leaves the signal for the parent to delete, and signals again per question", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi } = load();
		const ask = pi.tools.get("ask_question");

		await ask.execute("call-1", { question: "first?" });
		// The child must not consume its own signal: only the parent's watcher
		// deletes it, after steering the question into its session.
		expect(fs.existsSync(askFile())).toBe(true);

		expect(deliverAsk().question).toBe("first?");
		expect(fs.existsSync(askFile())).toBe(false);

		await ask.execute("call-2", { question: "second?" });
		expect(deliverAsk().question).toBe("second?");
	});

	it("is a tool error outside a subagent context", async () => {
		const { pi } = load();
		delete process.env.PI_SUBAGENT_SESSION;

		await expect(pi.tools.get("ask_question").execute("call-1", { question: "anyone?" })).rejects.toThrow(
			/PI_SUBAGENT_SESSION/,
		);
		expect(fs.existsSync(askFile())).toBe(false);
	});
});

describe("auto-exit on agent_end", () => {
	it("shuts the session down when the turn completed cleanly", () => {
		const { pi, ctx } = load();
		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);

		expect(ctx.shutdowns).toBe(1);
		expect(fs.existsSync(exitFile())).toBe(false);
	});

	it("stays open while a question is pending, then exits after the reply lands", async () => {
		const { pi, ctx } = load();
		fire(pi, "agent_start");
		await pi.tools.get("ask_question").execute("call-1", { question: "which one?" });

		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);
		expect(ctx.shutdowns).toBe(0);

		// The parent's reply arrives as the child's next turn.
		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);
		expect(ctx.shutdowns).toBe(1);
	});

	it("clears the pending question when a reply is steered into the running turn", async () => {
		const { pi, ctx } = load();
		fire(pi, "agent_start");
		await pi.tools.get("ask_question").execute("call-1", { question: "which one?" });

		// A mid-run steer fires `input` without a new `agent_start`.
		fire(pi, "input");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);

		expect(ctx.shutdowns).toBe(1);
	});

	it("stays open while its own children are in flight", () => {
		let running = 1;
		(globalThis as any)[RUNNING_CHILDREN_KEY] = () => running;
		const { pi, ctx } = load();

		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);
		expect(ctx.shutdowns).toBe(0);

		running = 0;
		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);
		expect(ctx.shutdowns).toBe(1);
	});

	it("does not exit after an abort", () => {
		const { pi, ctx } = load();
		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] }, ctx.ctx);

		expect(ctx.shutdowns).toBe(0);
	});

	it("writes the .exit sidecar so the parent reports a provider error", () => {
		const { pi, ctx } = load();
		fire(pi, "agent_start");
		fire(
			pi,
			"agent_end",
			{ messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded" }] },
			ctx.ctx,
		);

		expect(ctx.shutdowns).toBe(1);
		expect(JSON.parse(fs.readFileSync(exitFile(), "utf8"))).toEqual({
			type: "error",
			errorMessage: "overloaded",
			stopReason: "error",
		});
	});

	it("never exits when PI_SUBAGENT_AUTO_EXIT is unset", () => {
		delete process.env.PI_SUBAGENT_AUTO_EXIT;
		const { pi, ctx } = load();

		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);

		expect(ctx.shutdowns).toBe(0);
	});
});

describe("herdr lifecycle reporting", () => {
	it("sends nothing when HERDR_ENV is unset", async () => {
		delete process.env.HERDR_ENV;
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi, ctx } = load();

		fire(pi, "agent_start");
		await pi.tools.get("ask_question").execute("call-1", { question: "anyone?" });
		fire(pi, "agent_settled", { aborted: false }, ctx.ctx);
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);

		expect(herdr.calls).toEqual([]);
	});

	it("reports working, blocked and idle with the exact argv", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi, ctx } = load();

		fire(pi, "agent_start");
		expect(herdr.calls.at(-1)).toEqual([
			"pane",
			"report-agent",
			SURFACE,
			"--source",
			REPORT_SOURCE,
			"--agent",
			CHILD_NAME,
			"--state",
			"working",
		]);

		await pi.tools.get("ask_question").execute("call-1", { question: "which one?" });
		expect(herdr.calls.at(-1)?.at(-1)).toBe("blocked");
		// The parked session is blocked, not idle, when it settles.
		fire(pi, "agent_settled", { aborted: false }, ctx.ctx);
		expect(herdr.calls.at(-1)?.at(-1)).toBe("blocked");

		// The parent's reply lands: the next settle is idle.
		fire(pi, "agent_start");
		fire(pi, "agent_settled", { aborted: false }, ctx.ctx);
		expect(herdr.calls.at(-1)?.at(-1)).toBe("idle");
	});

	it("reports idle one last time before shutting down", () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi, ctx } = load();

		fire(pi, "agent_start");
		fire(pi, "agent_end", { messages: [{ role: "assistant", stopReason: "end" }] }, ctx.ctx);

		expect(ctx.shutdowns).toBe(1);
		expect(herdr.calls.at(-1)?.at(-1)).toBe("idle");
	});

	it("never throws when herdr fails or is missing", async () => {
		const failing = makeHerdr({ fail: true });
		setHerdrRunner(failing.runner);
		const first = load();
		expect(() => fire(first.pi, "agent_start")).not.toThrow();
		expect(first.ctx.shutdowns).toBe(0);

		const throwing = makeHerdr({ throw: true });
		setHerdrRunner(throwing.runner);
		const second = load();
		expect(() => fire(second.pi, "agent_start")).not.toThrow();
		await expect(
			second.pi.tools.get("ask_question").execute("call-1", { question: "still here?" }),
		).resolves.toBeDefined();
	});

	it("falls back to HERDR_PANE_ID when the parent recorded no surface", () => {
		expect(reportPaneId({ HERDR_ENV: "1", HERDR_PANE_ID: "w2:p1" } as NodeJS.ProcessEnv)).toBe("w2:p1");
		expect(reportPaneId({ HERDR_ENV: "1", PI_SUBAGENT_SURFACE: SURFACE } as NodeJS.ProcessEnv)).toBe(SURFACE);
		expect(reportPaneId({ HERDR_ENV: "1" } as NodeJS.ProcessEnv)).toBeUndefined();
		expect(reportPaneId({} as NodeJS.ProcessEnv)).toBeUndefined();
	});
});

describe("subagent card", () => {
	it("shows agent, state, task title and activity in three rows, and toggles the tool list", () => {
		process.env.PI_SUBAGENT_TASK = "Review the auth middleware";
		const { pi, ctx } = load(["ask_question", "bash", "read"]);

		expect(ctx.widgets).toHaveLength(1);
		expect(ctx.widgets[0].key).toBe(WIDGET_KEY);
		expect(ctx.widgets[0].options).toEqual({ placement: "aboveEditor" });

		const rows = renderWidget(ctx.widgets[0].content).split("\n");
		expect(rows).toHaveLength(3);
		expect(rows[0]).toContain(`[${CHILD_AGENT}]`);
		expect(rows[0]).toContain("working");
		expect(rows[1]).toContain("Review the auth middleware");
		expect(rows[2]).toContain("Starting up");
		expect(rows.join("\n")).not.toContain("tools");

		pi.shortcuts.get("ctrl+alt+o")?.handler(ctx.ctx);

		const expanded = renderWidget(ctx.widgets.at(-1)?.content);
		expect(expanded).toContain("3 tools");
		expect(expanded).toContain("ask_question");
		expect(expanded).toContain("read");
		delete process.env.PI_SUBAGENT_TASK;
	});

	it("describes the current tool call in plain language, then goes back to thinking", () => {
		const { pi, ctx } = load();
		const row3 = () => renderWidget(ctx.widgets[0].content).split("\n")[2];

		fire(pi, "agent_start");
		expect(row3()).toContain("Thinking");

		fire(pi, "tool_execution_start", { toolName: "read", args: { path: "/repo/src/auth/session.ts" } });
		expect(row3()).toContain("Reading auth/session.ts");

		fire(pi, "tool_execution_end", { toolName: "read" });
		expect(row3()).toContain("Thinking");
	});

	it("says it is waiting for the parent after ask_question, and working again once answered", async () => {
		const herdr = makeHerdr();
		setHerdrRunner(herdr.runner);
		const { pi, ctx } = load();
		const row1 = () => renderWidget(ctx.widgets[0].content).split("\n")[0];

		fire(pi, "agent_start");
		await pi.tools.get("ask_question").execute("call-1", { question: "which branch?" });
		fire(pi, "agent_end", { messages: [] }, ctx.ctx);
		expect(row1()).toContain("waiting for the parent");

		fire(pi, "agent_start");
		expect(row1()).toContain("working");
	});

	it("covers a short pane with the card alone, and never takes input", () => {
		const { ctx } = load();
		expect(ctx.overlays).toHaveLength(1);
		const { options, content } = ctx.overlays[0];
		expect(options.overlay).toBe(true);
		expect(options.overlayOptions.nonCapturing).toBe(true);
		expect(options.overlayOptions.visible(80, 6)).toBe(true);
		expect(options.overlayOptions.visible(80, 30)).toBe(false);

		const theme = { bg: (_n: string, t: string) => t, fg: (_n: string, t: string) => t, bold: (t: string) => t };
		const lines = content({ terminal: { rows: 5 }, requestRender() {} }, theme).render(60);
		expect(lines).toHaveLength(5);
		expect(lines[0]).toContain(`[${CHILD_AGENT}]`);
		expect(lines[3].trim()).toBe("");
	});

	it("renders no widget when the session has no UI", () => {
		const pi = makePi();
		childExtension(pi.api as any);
		const ctx = makeCtx(false);

		for (const handler of pi.handlers.get("session_start") ?? []) {
			handler({ type: "session_start" }, ctx.ctx);
		}

		expect(ctx.widgets).toEqual([]);
		expect(ctx.overlays).toEqual([]);
	});
});

describe("pure decision helpers", () => {
	it("only counts input after the first agent run as a takeover", () => {
		expect(shouldMarkUserTookOver(false)).toBe(false);
		expect(shouldMarkUserTookOver(true)).toBe(true);
	});

	it("treats a normal or errored turn as finished, an abort as not", () => {
		expect(shouldAutoExitOnAgentEnd(false, [{ role: "assistant", stopReason: "end" }])).toBe(true);
		expect(shouldAutoExitOnAgentEnd(false, [{ role: "assistant", stopReason: "error" }])).toBe(true);
		expect(shouldAutoExitOnAgentEnd(false, [{ role: "assistant", stopReason: "aborted" }])).toBe(false);
		expect(shouldAutoExitOnAgentEnd(false, [])).toBe(true);
		expect(shouldAutoExitOnAgentEnd(false, undefined)).toBe(true);
	});

	it("finds only the latest assistant turn's error", () => {
		expect(findLatestAssistantError(undefined)).toBeNull();
		expect(findLatestAssistantError([{ role: "assistant", stopReason: "end" }])).toBeNull();
		expect(
			findLatestAssistantError([
				{ role: "assistant", stopReason: "error", errorMessage: "old" },
				{ role: "assistant", stopReason: "end" },
			]),
		).toBeNull();
		expect(
			findLatestAssistantError([{ role: "assistant", stopReason: "error", errorMessage: " overloaded " }]),
		).toEqual({ errorMessage: "overloaded", stopReason: "error" });
		expect(findLatestAssistantError([{ role: "assistant", stopReason: "error" }])?.errorMessage).toContain(
			"stopReason=error",
		);
	});

	it("reads the running-children count defensively", () => {
		expect(runningChildrenCount()).toBe(0);
		(globalThis as any)[RUNNING_CHILDREN_KEY] = () => 2;
		expect(runningChildrenCount()).toBe(2);
		(globalThis as any)[RUNNING_CHILDREN_KEY] = () => {
			throw new Error("boom");
		};
		expect(runningChildrenCount()).toBe(0);
	});

	it("builds the report argv herdr expects", () => {
		expect(reportAgentArgs("w1:p2", "qa", "blocked")).toEqual([
			"pane",
			"report-agent",
			"w1:p2",
			"--source",
			"pi-setup",
			"--agent",
			"qa",
			"--state",
			"blocked",
		]);
	});
});
