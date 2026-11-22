/**
 * Tests for the subagent status widget (`extensions/subagents/status.ts`).
 *
 * The renderer is pure, so most cases are snapshots of the exact box at a fixed
 * clock and width: 0, 1 and 3 running entries, a `waiting` entry, a finished
 * entry, and truncation to a narrow terminal. The two I/O helpers are driven
 * through the injectable herdr runner (one `pane list` for every surface) and a
 * temp session file (the last-tool tail read).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type HerdrExec, type HerdrRunner, setHerdrRunner } from "./herdr.ts";
import {
	formatElapsed,
	mergeProbedState,
	paneStateToStatus,
	readLastTool,
	readPaneStates,
	renderStatus,
	stateLabel,
	type StatusEntry,
} from "./status.ts";

const NOW = 65_000;
const PANE_A = "w1:p2";
const PANE_B = "w1:p3";
const PANE_C = "w1:p4";

/** Snapshots are of what the user sees: drop the accent colour escapes. */
function plain(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
}

function running(overrides: Partial<StatusEntry> & { name: string }): StatusEntry {
	return { startTime: 0, state: "working", ...overrides };
}

function ok(stdout: string): HerdrExec {
	return { ok: true, code: 0, stdout, stderr: "" };
}

function paneListBody(panes: Array<{ pane_id: string; agent_status?: string }>): string {
	return JSON.stringify({ id: "cli:pane:list", result: { type: "pane_list", panes } });
}

describe("formatElapsed", () => {
	it("renders MM:SS, and H:MM:SS past an hour", () => {
		expect(formatElapsed(0, undefined, 65_000)).toBe("01:05");
		expect(formatElapsed(0, 6_000, 999_999)).toBe("00:06");
		expect(formatElapsed(0, undefined, 3_723_000)).toBe("1:02:03");
	});

	it("clamps a clock that went backwards to 00:00", () => {
		expect(formatElapsed(10_000, undefined, 0)).toBe("00:00");
	});
});

describe("stateLabel", () => {
	it("names the state, and freezes a finished entry", () => {
		expect(stateLabel(running({ name: "w" }))).toBe("working");
		expect(stateLabel(running({ name: "w", state: "waiting" }))).toBe("waiting");
		expect(stateLabel(running({ name: "w", state: "working", endTime: NOW, exitCode: 0 }))).toBe("done");
		expect(stateLabel(running({ name: "w", state: "failed", endTime: NOW, exitCode: 2 }))).toBe(
			"failed (exit 2)",
		);
	});
});

describe("renderStatus", () => {
	it("renders an empty box for no subagents", () => {
		expect(plain(renderStatus([], 40, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ────────────── 0 running ─╮",
			  "╰──────────────────────────────────────╯",
			]
		`);
	});

	it("renders one running subagent", () => {
		const entries = [running({ name: "worker", agent: "backend-dev", startTime: 0 })];
		expect(plain(renderStatus(entries, 40, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ────────────── 1 running ─╮",
			  "│ ⟳ 01:05  worker (backend-... working │",
			  "╰──────────────────────────────────────╯",
			]
		`);
	});

	it("renders three running subagents with their state and last tool", () => {
		const entries = [
			running({ name: "worker", agent: "backend-dev", startTime: 0, state: "working", lastTool: "bash" }),
			running({ name: "scout", agent: "codebase-auditor", startTime: 30_000, state: "blocked" }),
			running({ name: "qa", startTime: 60_000, state: "idle" }),
		];
		expect(plain(renderStatus(entries, 60, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ────────────────────────────────── 3 running ─╮",
			  "│ ⟳ 01:05  worker (backend-dev)             working · bash │",
			  "│ ! 00:35  scout (codebase-auditor)                blocked │",
			  "│ … 00:05  qa                                         idle │",
			  "╰──────────────────────────────────────────────────────────╯",
			]
		`);
	});

	it("marks a subagent parked on ask_question as waiting", () => {
		const entries = [running({ name: "worker", startTime: 0, state: "waiting" })];
		expect(plain(renderStatus(entries, 40, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ────────────── 1 running ─╮",
			  "│ ? 01:05  worker              waiting │",
			  "╰──────────────────────────────────────╯",
			]
		`);
	});

	it("keeps a finished entry with a frozen elapsed time", () => {
		const entries = [
			running({ name: "worker", agent: "backend-dev", startTime: 0, state: "working" }),
			running({ name: "scout", startTime: 0, state: "done", endTime: 30_000, exitCode: 0 }),
		];
		expect(plain(renderStatus(entries, 48, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ───────────── 1 running · 1 done ─╮",
			  "│ ⟳ 01:05  worker (backend-dev)        working │",
			  "│ ✓ 00:30  scout                          done │",
			  "╰──────────────────────────────────────────────╯",
			]
		`);
	});

	it("truncates to a narrow terminal without overflowing the width", () => {
		const entries = [
			running({ name: "a-very-long-subagent-name", agent: "backend-dev", startTime: 0, lastTool: "bash" }),
			running({ name: "scout", agent: "codebase-auditor", startTime: 0, state: "blocked" }),
		];
		for (const width of [20, 12, 4, 1]) {
			const lines = renderStatus(entries, width, NOW);
			expect(lines).toHaveLength(4);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		expect(plain(renderStatus(entries, 20, NOW))).toMatchInlineSnapshot(`
			[
			  "╭─ Subagents ──────╮",
			  "│ ⟳ 01:05  a-ver...│",
			  "│ ! 01:05  scout...│",
			  "╰──────────────────╯",
			]
		`);
	});

	it("renders nothing for a zero or negative width", () => {
		expect(renderStatus([running({ name: "worker" })], 0, NOW)).toEqual([]);
		expect(renderStatus([running({ name: "worker" })], -5, NOW)).toEqual([]);
	});
});

describe("paneStateToStatus", () => {
	it("maps herdr's agent states, and a vanished pane to gone", () => {
		expect(paneStateToStatus({ present: true, status: "working" })).toBe("working");
		expect(paneStateToStatus({ present: true, status: "blocked" })).toBe("blocked");
		expect(paneStateToStatus({ present: true, status: "idle" })).toBe("idle");
		expect(paneStateToStatus({ present: true, status: "done" })).toBe("done");
		expect(paneStateToStatus({ present: true })).toBe("unknown");
		expect(paneStateToStatus({ present: false })).toBe("gone");
	});
});

describe("mergeProbedState", () => {
	it("keeps a local waiting state over herdr's blocked/idle", () => {
		expect(mergeProbedState("waiting", "blocked")).toBe("waiting");
		expect(mergeProbedState("waiting", "idle")).toBe("waiting");
	});

	it("lets a working report win, and otherwise takes the probe", () => {
		expect(mergeProbedState("waiting", "working")).toBe("working");
		expect(mergeProbedState("starting", "working")).toBe("working");
		expect(mergeProbedState("working", "idle")).toBe("idle");
		expect(mergeProbedState(undefined, "gone")).toBe("gone");
	});
});

describe("readPaneStates", () => {
	let calls: string[][];

	function install(runner: (argv: readonly string[]) => HerdrExec): void {
		calls = [];
		const fake: HerdrRunner = {
			sync: () => ok("{}"),
			async: async (argv) => {
				calls.push([...argv]);
				return runner(argv);
			},
		};
		setHerdrRunner(fake);
	}

	afterEach(() => setHerdrRunner(null));

	it("answers every surface from a single pane list", async () => {
		install(() =>
			ok(
				paneListBody([
					{ pane_id: PANE_A, agent_status: "working" },
					{ pane_id: PANE_B, agent_status: "blocked" },
				]),
			),
		);

		const states = await readPaneStates([PANE_A, PANE_B, PANE_C]);

		expect(calls).toEqual([["pane", "list"]]);
		expect(states.get(PANE_A)).toEqual({ present: true, status: "working", agent: undefined, cwd: undefined });
		expect(states.get(PANE_B)?.status).toBe("blocked");
		expect(states.get(PANE_C)).toEqual({ present: false });
	});

	it("returns an empty map when the probe fails, without probing again", async () => {
		install(() => ({ ok: false, code: 1, stdout: "", stderr: "socket closed" }));
		expect((await readPaneStates([PANE_A])).size).toBe(0);
		expect(calls).toHaveLength(1);
	});

	it("does not call herdr at all when nothing is running", async () => {
		install(() => ok(paneListBody([])));
		expect((await readPaneStates([])).size).toBe(0);
		expect(calls).toEqual([]);
	});
});

describe("readLastTool", () => {
	let dir: string;
	let sessionFile: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-status-"));
		sessionFile = path.join(dir, "child.jsonl");
	});

	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function writeLines(lines: string[]): void {
		fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`);
	}

	it("reads the last tool call in flight", () => {
		writeLines([
			JSON.stringify({ type: "message", id: "1", message: { role: "user", content: [] } }),
			JSON.stringify({
				type: "message",
				id: "2",
				message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "grep", arguments: {} }] },
			}),
		]);
		expect(readLastTool(sessionFile)).toBe("grep");
	});

	it("prefers a completed toolResult over an older toolCall", () => {
		writeLines([
			JSON.stringify({
				type: "message",
				id: "1",
				message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "grep", arguments: {} }] },
			}),
			JSON.stringify({
				type: "message",
				id: "2",
				message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "ok" }] },
			}),
		]);
		expect(readLastTool(sessionFile)).toBe("bash");
	});

	it("survives a tail read that starts mid-line", () => {
		const filler = "x".repeat(200);
		const last = JSON.stringify({
			type: "message",
			id: "2",
			message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: filler }] },
		});
		writeLines([
			JSON.stringify({ type: "message", id: "1", message: { role: "user", content: [{ type: "text", text: filler }] } }),
			last,
		]);
		// Budget covers the last line plus a sliver of the one before it, so the
		// tail starts inside a JSON object: that partial line is skipped, not fatal.
		expect(readLastTool(sessionFile, last.length + 5)).toBe("read");
		// A budget that lands inside the only tool line has nothing left to parse.
		expect(readLastTool(sessionFile, 40)).toBeUndefined();
	});

	it("returns undefined for a missing file, an empty file, or no tool calls", () => {
		expect(readLastTool(path.join(dir, "absent.jsonl"))).toBeUndefined();
		fs.writeFileSync(sessionFile, "");
		expect(readLastTool(sessionFile)).toBeUndefined();
		writeLines([JSON.stringify({ type: "message", id: "1", message: { role: "user", content: [] } })]);
		expect(readLastTool(sessionFile)).toBeUndefined();
	});
});
