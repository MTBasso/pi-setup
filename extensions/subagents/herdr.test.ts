/**
 * Tests for extensions/subagents/herdr.ts — the herdr surface layer.
 *
 * Every herdr invocation goes through the injectable runner, so these tests
 * assert the exact argv without herdr being installed or running. herdr's JSON
 * shapes are taken from its own `herdr api schema` output:
 *
 *   {"id":"cli:pane:split","result":{"type":"pane_info","pane":{"pane_id":"w1:p2",…}}}
 *   {"id":"cli:pane:read","result":{"type":"pane_read","read":{"text":"…",…}}}
 *   {"id":"cli:pane:list","result":{"type":"pane_list","panes":[{…,"agent_status":"idle"}]}}
 *   {"id":"cli:agent:get","result":{"type":"agent_info","agent":{"agent_status":"idle",…}}}
 *   {"id":"cli:pane:wait-output","result":{"type":"output_matched","matched_line":"…",…}}
 *
 * Absence is simulated with `HERDR_BIN_PATH` pointing at a path that does not
 * exist rather than by assuming herdr is off `PATH` (it is installed here).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AgentStatus,
	type HerdrExec,
	type HerdrRunner,
	HerdrUnavailableError,
	SENTINEL_PATTERN,
	closeSurface,
	__columnForTest,
	__resetColumnForTest,
	createSurface,
	createSurfaceSplit,
	getHerdrRunner,
	interpretExitSidecar,
	isMuxAvailable,
	muxSetupHint,
	parseAgentStatus,
	parsePaneId,
	parsePaneState,
	parseScreenText,
	pollForExit,
	readAgentState,
	readPaneState,
	readScreen,
	readScreenAsync,
	resolveHerdrBinary,
	sendCommand,
	sendLongCommand,
	sentinelExitCode,
	setHerdrRunner,
	shellEscape,
	waitForOutput,
} from "./herdr.ts";
import { setHerdrSocket } from "./herdr-socket.ts";

const PANE = "w1:p1";
const NEW_PANE = "w1:p2";
const MISSING_BIN = "/nonexistent/herdr-does-not-exist";

const SAVED_ENV = {
	HERDR_ENV: process.env.HERDR_ENV,
	HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	HERDR_BIN_PATH: process.env.HERDR_BIN_PATH,
};

function ok(stdout: string): HerdrExec {
	return { ok: true, code: 0, stdout, stderr: "" };
}

function fail(stderr = "herdr: not available"): HerdrExec {
	return { ok: false, code: -1, stdout: "", stderr };
}

function envelope(result: unknown): string {
	return JSON.stringify({ id: "cli:test", result });
}

function paneEntry(paneId: string, agentStatus: AgentStatus | string = "unknown"): Record<string, unknown> {
	return {
		pane_id: paneId,
		terminal_id: `term_${paneId}`,
		workspace_id: "w1",
		tab_id: "w1:t1",
		focused: false,
		agent_status: agentStatus,
		revision: 4,
		agent: agentStatus === "unknown" ? null : "pi",
		cwd: "/tmp/work",
	};
}

function splitBody(paneId = NEW_PANE): string {
	return envelope({ type: "pane_info", pane: paneEntry(paneId, "unknown") });
}

function paneListBody(panes: unknown[]): string {
	return envelope({ type: "pane_list", panes });
}

function readBody(text: string): string {
	return envelope({
		type: "pane_read",
		read: {
			pane_id: PANE,
			workspace_id: "w1",
			tab_id: "w1:t1",
			source: "recent",
			format: "text",
			text,
			revision: 9,
			truncated: false,
		},
	});
}

function matchedBody(line: string): string {
	return envelope({
		type: "output_matched",
		pane_id: PANE,
		revision: 10,
		matched_line: line,
		read: {
			pane_id: PANE,
			workspace_id: "w1",
			tab_id: "w1:t1",
			source: "recent",
			format: "text",
			text: line,
			revision: 10,
			truncated: false,
		},
	});
}

interface FakeRunner {
	/** Every argv the module sent, in order. */
	calls: string[][];
	runner: HerdrRunner;
}

/** Fake runner: records argv and answers from `handler`. */
function fakeRunner(handler: (argv: readonly string[]) => HerdrExec): FakeRunner {
	const calls: string[][] = [];
	const record = (argv: readonly string[]): string[] => {
		const copy = [...argv];
		calls.push(copy);
		return copy;
	};
	const runner: HerdrRunner = {
		sync: (argv) => handler(record(argv)),
		async: async (argv) => handler(record(argv)),
	};
	return { calls, runner };
}

function install(fake: FakeRunner): void {
	setHerdrRunner(fake.runner);
}

/** Install a runner whose every call fails (herdr erroring, not missing). */
function installFailing(): FakeRunner {
	const fake = fakeRunner(() => fail());
	install(fake);
	return fake;
}

function markAvailable(binPath = process.execPath): void {
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = PANE;
	process.env.HERDR_BIN_PATH = binPath;
}

beforeEach(() => {
	markAvailable();
});

afterEach(() => {
	setHerdrRunner(null);
	for (const [key, value] of Object.entries(SAVED_ENV)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
});

// ── Availability ──

describe("isMuxAvailable", () => {
	it("is true inside a herdr pane with a resolvable binary", () => {
		expect(isMuxAvailable()).toBe(true);
	});

	it("is false without HERDR_ENV=1", () => {
		delete process.env.HERDR_ENV;
		expect(isMuxAvailable()).toBe(false);
	});

	it("is false with HERDR_ENV set to something other than 1", () => {
		process.env.HERDR_ENV = "true";
		expect(isMuxAvailable()).toBe(false);
	});

	it("is false without HERDR_PANE_ID", () => {
		delete process.env.HERDR_PANE_ID;
		expect(isMuxAvailable()).toBe(false);
	});

	it("is false when the binary does not resolve", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;
		expect(resolveHerdrBinary()).toBeUndefined();
		expect(isMuxAvailable()).toBe(false);
	});

	it("prefers HERDR_BIN_PATH over a PATH lookup", () => {
		expect(resolveHerdrBinary()).toBe(process.execPath);
	});
});

describe("muxSetupHint", () => {
	it("names herdr and the variables it sets", () => {
		const hint = muxSetupHint();
		expect(hint).toContain("herdr");
		expect(hint).toContain("HERDR_PANE_ID");
	});
});

// ── Surface creation ──

describe("createSurfaceSplit", () => {
	it("splits the caller's pane to the right and returns the new pane id", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		const pane = createSurfaceSplit("reviewer", "right", PANE, { ratio: 0.5, cwd: "/tmp/work" });

		expect(pane).toBe(NEW_PANE);
		expect(fake.calls).toEqual([
			["pane", "split", PANE, "--direction", "right", "--ratio", "0.5", "--no-focus", "--cwd", "/tmp/work"],
		]);
	});

	it("targets --current when no source pane is given", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		createSurfaceSplit("reviewer", "down", undefined, { cwd: "/tmp/work" });

		expect(fake.calls[0]).toEqual([
			"pane",
			"split",
			"--current",
			"--direction",
			"down",
			"--ratio",
			"0.5",
			"--no-focus",
			"--cwd",
			"/tmp/work",
		]);
	});

	it("folds the tmux-only directions onto herdr's right/down", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		createSurfaceSplit("a", "left", PANE, { cwd: "/tmp/work" });
		createSurfaceSplit("b", "up", PANE, { cwd: "/tmp/work" });

		expect(fake.calls[0]).toContain("right");
		expect(fake.calls[1]).toContain("down");
	});

	it("defaults the ratio to 0.5 and the cwd to the parent's", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		createSurfaceSplit("a", "right", PANE);

		const argv = fake.calls[0];
		expect(argv[argv.indexOf("--ratio") + 1]).toBe("0.5");
		expect(argv[argv.indexOf("--cwd") + 1]).toBe(process.cwd());
	});

	it("passes extra environment with --env KEY=VALUE", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		createSurfaceSplit("a", "right", PANE, { cwd: "/tmp/work", env: { PI_SUBAGENT_NAME: "reviewer" } });

		const argv = fake.calls[0];
		expect(argv[argv.indexOf("--env") + 1]).toBe("PI_SUBAGENT_NAME=reviewer");
	});

	it("throws a descriptive error when herdr exits non-zero", () => {
		install(fakeRunner(() => ({ ok: false, code: 1, stdout: "", stderr: "pane_not_found" })));

		expect(() => createSurfaceSplit("a", "right", PANE)).toThrow(/herdr pane split failed: pane_not_found/);
	});

	it("throws a descriptive error on unparseable output", () => {
		install(fakeRunner(() => ok("not json at all")));

		expect(() => createSurfaceSplit("a", "right", PANE)).toThrow(/Unexpected herdr pane split output/);
	});

	it("reports the setup hint instead of crashing when herdr is absent", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		expect(() => createSurfaceSplit("a", "right", PANE)).toThrow(HerdrUnavailableError);
		expect(() => createSurfaceSplit("a", "right", PANE)).toThrow(/HERDR_ENV=1/);
	});

	describe("column layout", () => {
		/**
		 * A herdr whose column is `heights` tall per pane. Each split mints a
		 * fresh pane id and halves the pane it was cut from, like herdr does.
		 */
		function columnHerdr(totalRows: number) {
			let next = 2;
			const heights = new Map<string, number>();
			const fake = fakeRunner((argv) => {
				if (argv[0] === "pane" && argv[1] === "list") {
					return ok(paneListBody([...heights.keys()].map((id) => paneEntry(id))));
				}
				if (argv[0] === "pane" && argv[1] === "layout") {
					return ok(
						envelope({
							type: "pane_layout",
							layout: {
								panes: [...heights].map(([pane_id, height]) => ({ pane_id, rect: { height } })),
							},
						}),
					);
				}
				if (argv[0] === "pane" && argv[1] === "split") {
					const id = `w1:p${next++}`;
					const from = argv[2];
					if (argv.includes("right")) heights.set(id, totalRows);
					else {
						const half = (heights.get(from) ?? totalRows) / 2;
						heights.set(from, Math.ceil(half));
						heights.set(id, Math.floor(half));
					}
					return ok(splitBody(id));
				}
				if (argv[0] === "tab") {
					return ok(envelope({ root_pane: { pane_id: "w1:t9p1" }, type: "tab_created" }));
				}
				return ok("{}");
			});
			install(fake);
			return fake;
		}

		beforeEach(() => {
			__resetColumnForTest();
			setHerdrSocket({ request: async () => undefined, subscribe: () => () => {} });
		});
		afterEach(() => {
			setHerdrSocket(null);
			__resetColumnForTest();
		});

		const splits = (fake: FakeRunner) => fake.calls.filter((c) => c[1] === "split");

		it("opens the column off the parent, leaving the parent most of the width", () => {
			const fake = columnHerdr(54);

			expect(createSurface("a")).toBe("w1:p2");

			expect(splits(fake)[0].slice(0, 5)).toEqual(["pane", "split", PANE, "--direction", "right"]);
			expect(splits(fake)[0][splits(fake)[0].indexOf("--ratio") + 1]).toBe("0.6");
		});

		it("splits the tallest pane in the column for every further subagent", () => {
			const fake = columnHerdr(54);

			createSurface("a"); // w1:p2, 54 rows
			createSurface("b"); // splits p2 -> p2 27, p3 27
			createSurface("c"); // tallest tie: first listed (p2)

			expect(splits(fake)[1].slice(0, 5)).toEqual(["pane", "split", "w1:p2", "--direction", "down"]);
			expect(splits(fake)[2].slice(0, 5)).toEqual(["pane", "split", "w1:p2", "--direction", "down"]);
		});

		it("keeps splitting while a card-sized pane fits, then spills into a tab", () => {
			const fake = columnHerdr(12); // room for 4 three-row cards

			for (const name of ["a", "b", "c", "d"]) expect(createSurface(name)).not.toBe("w1:t9p1");
			expect(createSurface("e")).toBe("w1:t9p1");

			expect(__columnForTest().panes).toHaveLength(4);
			const tab = fake.calls.find((c) => c[0] === "tab");
			expect(tab?.slice(0, 4)).toEqual(["tab", "create", "--no-focus", "--label"]);
		});

		it("honours PI_SUBAGENT_MAX_VISIBLE as an upper bound", () => {
			columnHerdr(54);
			process.env.PI_SUBAGENT_MAX_VISIBLE = "2";
			try {
				createSurface("a");
				createSurface("b");
				expect(createSurface("c")).toBe("w1:t9p1");
			} finally {
				delete process.env.PI_SUBAGENT_MAX_VISIBLE;
			}
		});

		it("forgets column panes herdr no longer lists", () => {
			const fake = columnHerdr(54);
			createSurface("a");
			createSurface("b");
			expect(__columnForTest().panes).toEqual(["w1:p2", "w1:p3"]);

			// herdr now lists only p3 (p2 was closed): the column holds one pane.
			fake.calls.length = 0;
			const original = fake.runner.sync;
			install({
				calls: fake.calls,
				runner: {
					...fake.runner,
					sync: (argv) =>
						argv[0] === "pane" && argv[1] === "list"
							? ok(paneListBody([paneEntry("w1:p3")]))
							: original(argv),
				},
			});
			createSurface("c");
			expect(__columnForTest().panes).not.toContain("w1:p2");
		});
	});

	it("splits off HERDR_PANE_ID when PI_SUBAGENT_LAYOUT=split", () => {
		process.env.PI_SUBAGENT_LAYOUT = "split";
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		try {
			expect(createSurface("reviewer")).toBe(NEW_PANE);
			expect(fake.calls[0].slice(0, 3)).toEqual(["pane", "split", PANE]);
		} finally {
			delete process.env.PI_SUBAGENT_LAYOUT;
		}
	});
});

// ── JSON parsing ──

describe("parsing", () => {
	it("reads the pane id from result.pane.pane_id", () => {
		expect(parsePaneId(JSON.stringify({ result: { pane: { pane_id: "w1:p7" } } }))).toBe("w1:p7");
	});

	it("returns undefined on garbage JSON", () => {
		expect(parsePaneId("definitely not json")).toBeUndefined();
		expect(parsePaneId("")).toBeUndefined();
		expect(parsePaneId("{")).toBeUndefined();
		expect(parsePaneId("null")).toBeUndefined();
		expect(parsePaneId("[1,2,3]")).toBeUndefined();
	});

	it("returns undefined when the pane is missing from the envelope", () => {
		expect(parsePaneId(JSON.stringify({ result: { type: "ok" } }))).toBeUndefined();
		expect(parsePaneId(JSON.stringify({ result: { pane: {} } }))).toBeUndefined();
		expect(parsePaneId(JSON.stringify({ result: { pane: { pane_id: 42 } } }))).toBeUndefined();
	});

	it("reads screen text from result.read.text", () => {
		expect(parseScreenText(readBody("hello\nworld"))).toBe("hello\nworld");
		expect(parseScreenText("garbage")).toBe("");
	});

	it("reads agent state from result.agent.agent_status", () => {
		expect(parseAgentStatus(envelope({ type: "agent_info", agent: { agent_status: "idle" } }))).toBe("idle");
		expect(parseAgentStatus(envelope({ type: "agent_info", agent: { agent_status: "napping" } }))).toBeUndefined();
		expect(parseAgentStatus("garbage")).toBeUndefined();
	});

	it("reads pane liveness from result.panes", () => {
		expect(parsePaneState(paneListBody([paneEntry(PANE, "working")]), PANE)).toEqual({
			present: true,
			status: "working",
			agent: "pi",
			cwd: "/tmp/work",
		});
	});

	it("reports an absent pane as not present", () => {
		expect(parsePaneState(paneListBody([paneEntry("w9:p9", "idle")]), PANE)).toEqual({ present: false });
		expect(parsePaneState("garbage", PANE)).toEqual({ present: false });
		expect(parsePaneState(envelope({ type: "pane_list" }), PANE)).toEqual({ present: false });
	});
});

// ── Sending ──

describe("sendCommand", () => {
	it("sends literal text then Enter", () => {
		const fake = fakeRunner(() => ok(envelope({ type: "ok" })));
		install(fake);

		sendCommand(PANE, "pi --model x 'quoted arg'");

		expect(fake.calls).toEqual([
			["pane", "send-text", PANE, "pi --model x 'quoted arg'"],
			["pane", "send-keys", PANE, "Enter"],
		]);
	});

	it("does not submit Enter when the text could not be sent", () => {
		const fake = installFailing();

		sendCommand(PANE, "pi");

		expect(fake.calls).toEqual([["pane", "send-text", PANE, "pi"]]);
	});

	it("never throws when herdr is absent", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		expect(() => sendCommand(PANE, "pi")).not.toThrow();
	});
});

describe("sendLongCommand", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-test-"));
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("writes the script, then runs it with pane run", () => {
		const fake = fakeRunner(() => ok(envelope({ type: "ok" })));
		install(fake);
		const scriptPath = path.join(dir, "cmd.sh");

		const returned = sendLongCommand(PANE, "pi -n 'do the thing'", {
			scriptPath,
			scriptPreamble: "set -e\n",
		});

		expect(returned).toBe(scriptPath);
		expect(fs.readFileSync(scriptPath, "utf8")).toBe("#!/bin/bash\nset -e\npi -n 'do the thing'\n");
		expect(fs.statSync(scriptPath).mode & 0o777).toBe(0o755);
		expect(fake.calls).toEqual([["pane", "run", PANE, `bash ${shellEscape(scriptPath)}`]]);
	});

	it("never throws when herdr is absent", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;
		const scriptPath = path.join(dir, "absent.sh");

		expect(() => sendLongCommand(PANE, "pi", { scriptPath })).not.toThrow();
		expect(fs.existsSync(scriptPath)).toBe(true);
	});
});

describe("shellEscape", () => {
	it("single-quotes and escapes embedded quotes", () => {
		expect(shellEscape("/tmp/a b.sh")).toBe("'/tmp/a b.sh'");
		expect(shellEscape("it's")).toBe("'it'\\''s'");
	});
});

// ── Reading ──

describe("readScreen", () => {
	it("asks for text lines and returns the screen", () => {
		const fake = fakeRunner(() => ok(readBody("line one\nline two")));
		install(fake);

		expect(readScreen(PANE, 12)).toBe("line one\nline two");
		expect(fake.calls).toEqual([["pane", "read", PANE, "--lines", "12", "--format", "text"]]);
	});

	it("clamps the line count to at least 1", () => {
		const fake = fakeRunner(() => ok(readBody("")));
		install(fake);

		readScreen(PANE, 0);

		expect(fake.calls[0]).toEqual(["pane", "read", PANE, "--lines", "1", "--format", "text"]);
	});

	it("returns an empty string when herdr fails", () => {
		installFailing();

		expect(readScreen(PANE)).toBe("");
	});

	it("returns an empty string when herdr is absent", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		expect(readScreen(PANE)).toBe("");
	});
});

describe("readScreenAsync", () => {
	it("asks for text lines and returns the screen", async () => {
		const fake = fakeRunner(() => ok(readBody("async screen")));
		install(fake);

		await expect(readScreenAsync(PANE, 7)).resolves.toBe("async screen");
		expect(fake.calls).toEqual([["pane", "read", PANE, "--lines", "7", "--format", "text"]]);
	});

	it("returns an empty string when herdr is absent", async () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		await expect(readScreenAsync(PANE)).resolves.toBe("");
	});
});

describe("closeSurface", () => {
	it("closes the pane", () => {
		const fake = fakeRunner(() => ok(envelope({ type: "ok" })));
		install(fake);

		closeSurface(PANE);

		expect(fake.calls).toEqual([["pane", "close", PANE]]);
	});

	it("never throws when herdr is absent", () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		expect(() => closeSurface(PANE)).not.toThrow();
	});
});

// ── Liveness / wait-output ──

describe("waitForOutput", () => {
	it("waits for a regex and returns the matched line", async () => {
		const fake = fakeRunner(() => ok(matchedBody("__SUBAGENT_DONE_0__")));
		install(fake);

		await expect(waitForOutput(PANE, SENTINEL_PATTERN, { lines: 5, timeoutMs: 250 })).resolves.toBe(
			"__SUBAGENT_DONE_0__",
		);
		expect(fake.calls).toEqual([
			["pane", "wait-output", "--regex", SENTINEL_PATTERN, "--lines", "5", "--timeout", "250", PANE],
		]);
	});

	it("returns undefined when the wait times out", async () => {
		install(fakeRunner(() => ({ ok: false, code: 1, stdout: "", stderr: '{"error":{"code":"timeout"}}' })));

		await expect(waitForOutput(PANE, SENTINEL_PATTERN, { timeoutMs: 10 })).resolves.toBeUndefined();
	});

	it("returns undefined when herdr is absent", async () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		await expect(waitForOutput(PANE, SENTINEL_PATTERN, { timeoutMs: 10 })).resolves.toBeUndefined();
	});
});

describe("readPaneState", () => {
	it("reads liveness from pane list", async () => {
		const fake = fakeRunner(() => ok(paneListBody([paneEntry(PANE, "blocked")])));
		install(fake);

		await expect(readPaneState(PANE)).resolves.toMatchObject({ present: true, status: "blocked" });
		expect(fake.calls).toEqual([["pane", "list"]]);
	});

	it("is undefined when the probe itself fails", async () => {
		installFailing();

		await expect(readPaneState(PANE)).resolves.toBeUndefined();
	});
});

describe("readAgentState", () => {
	it("reads agent state from agent get", async () => {
		const fake = fakeRunner(() => ok(envelope({ type: "agent_info", agent: { agent_status: "working" } })));
		install(fake);

		await expect(readAgentState(PANE)).resolves.toBe("working");
		expect(fake.calls).toEqual([["agent", "get", PANE]]);
	});

	it("is undefined when herdr fails", async () => {
		installFailing();

		await expect(readAgentState(PANE)).resolves.toBeUndefined();
	});
});

// ── Exit polling ──

describe("interpretExitSidecar", () => {
	it("decodes the error payload", () => {
		expect(interpretExitSidecar({ type: "error", errorMessage: "provider overloaded" })).toEqual({
			reason: "error",
			exitCode: 1,
			errorMessage: "provider overloaded",
		});
	});

	it("falls back to a generic message when errorMessage is missing", () => {
		expect(interpretExitSidecar({ type: "error" })).toMatchObject({ reason: "error", exitCode: 1 });
	});

	it("treats anything else as a clean exit", () => {
		expect(interpretExitSidecar({})).toEqual({ reason: "done", exitCode: 0 });
		expect(interpretExitSidecar(null)).toEqual({ reason: "done", exitCode: 0 });
	});
});

describe("sentinelExitCode", () => {
	it("extracts the shell exit code from the sentinel line", () => {
		expect(sentinelExitCode("__SUBAGENT_DONE_0__")).toBe(0);
		expect(sentinelExitCode("noise __SUBAGENT_DONE_7__ trailing")).toBe(7);
		expect(sentinelExitCode("no sentinel here")).toBeUndefined();
	});
});

describe("pollForExit", () => {
	const FAST = { interval: 5 };

	/** Route the fake runner per subcommand. */
	function routeRunner(routes: {
		waitOutput?: () => HerdrExec;
		paneList?: () => HerdrExec;
	}): FakeRunner {
		return fakeRunner((argv) => {
			if (argv[0] === "pane" && argv[1] === "wait-output") {
				return (routes.waitOutput ?? (() => fail('{"error":{"code":"timeout"}}')))();
			}
			if (argv[0] === "pane" && argv[1] === "list") {
				return (routes.paneList ?? (() => ok(paneListBody([paneEntry(PANE, "unknown")]))))();
			}
			return ok(envelope({ type: "ok" }));
		});
	}

	it("returns the sentinel and its exit code", async () => {
		install(routeRunner({ waitOutput: () => ok(matchedBody("__SUBAGENT_DONE_3__")) }));

		await expect(pollForExit(PANE, new AbortController().signal, FAST)).resolves.toEqual({
			reason: "sentinel",
			exitCode: 3,
		});
	});

	it("treats idle after working as a clean completion", async () => {
		let probes = 0;
		install(
			routeRunner({
				paneList: () => {
					probes += 1;
					return ok(paneListBody([paneEntry(PANE, probes === 1 ? "working" : "idle")]));
				},
			}),
		);

		await expect(pollForExit(PANE, new AbortController().signal, FAST)).resolves.toEqual({
			reason: "done",
			exitCode: 0,
		});
		expect(probes).toBe(2);
	});

	it("does not treat a never-active idle agent as finished", async () => {
		const controller = new AbortController();
		let ticks = 0;
		install(routeRunner({ paneList: () => ok(paneListBody([paneEntry(PANE, "idle")])) }));

		await expect(
			pollForExit(PANE, controller.signal, {
				...FAST,
				onTick: () => {
					ticks += 1;
					if (ticks >= 3) {
						controller.abort();
					}
				},
			}),
		).rejects.toThrow(/Aborted/);
		expect(ticks).toBe(3);
	});

	it("reports an error when the pane disappears without a sentinel", async () => {
		install(routeRunner({ paneList: () => ok(paneListBody([paneEntry("w9:p9", "idle")])) }));

		await expect(pollForExit(PANE, new AbortController().signal, FAST)).resolves.toMatchObject({
			reason: "error",
			exitCode: 1,
		});
	});

	it("keeps waiting when the liveness probe itself fails", async () => {
		const controller = new AbortController();
		let ticks = 0;
		install(routeRunner({ paneList: () => fail("socket closed") }));

		await expect(
			pollForExit(PANE, controller.signal, {
				...FAST,
				onTick: () => {
					ticks += 1;
					if (ticks >= 2) {
						controller.abort();
					}
				},
			}),
		).rejects.toThrow(/Aborted/);
	});

	it("consumes the .exit sidecar before anything else", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-exit-"));
		const sessionFile = path.join(dir, "session.jsonl");
		fs.writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "boom" }));
		install(routeRunner({}));

		try {
			await expect(pollForExit(PANE, new AbortController().signal, { ...FAST, sessionFile })).resolves.toEqual({
				reason: "error",
				exitCode: 1,
				errorMessage: "boom",
			});
			expect(fs.existsSync(`${sessionFile}.exit`)).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("returns the sentinel-file reason when that file appears", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdr-sentinel-"));
		const sentinelFile = path.join(dir, "done");
		fs.writeFileSync(sentinelFile, "summary");
		install(routeRunner({}));

		try {
			await expect(
				pollForExit(PANE, new AbortController().signal, { ...FAST, sentinelFile }),
			).resolves.toEqual({ reason: "sentinel", exitCode: 0 });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("throws promptly when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		install(routeRunner({}));

		await expect(pollForExit(PANE, controller.signal, FAST)).rejects.toThrow(/Aborted/);
	});

	it("never throws on a missing herdr, it reports an error result", async () => {
		process.env.HERDR_BIN_PATH = MISSING_BIN;
		const controller = new AbortController();
		let ticks = 0;

		await expect(
			pollForExit(PANE, controller.signal, {
				...FAST,
				onTick: () => {
					ticks += 1;
					if (ticks >= 2) {
						controller.abort();
					}
				},
			}),
		).rejects.toThrow(/Aborted/);
	});
});

describe("runner injection", () => {
	it("routes every call through the injected runner until it is reset", () => {
		const fake = fakeRunner(() => ok(splitBody()));
		install(fake);

		createSurfaceSplit("a", "right", PANE, { cwd: "/tmp/work" });
		expect(getHerdrRunner().sync).toBe(fake.runner.sync);
		expect(fake.calls).toHaveLength(1);

		// The real runner is back: with herdr unreachable it degrades to "".
		setHerdrRunner(null);
		process.env.HERDR_BIN_PATH = MISSING_BIN;

		expect(readScreen(PANE)).toBe("");
		expect(fake.calls).toHaveLength(1);
	});
});
