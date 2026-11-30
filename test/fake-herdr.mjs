#!/usr/bin/env node
/**
 * fake-herdr — a stand-in for the herdr CLI, for tests that need the real
 * spawn/poll path without a herdr pane.
 *
 * `extensions/subagents/herdr.ts` shells out to a binary named by
 * `HERDR_BIN_PATH`. Pointing that at this file means `defaultHerdrRunner` — the
 * production runner, `spawnSync`/`execFile` and all — is what runs during the
 * lifecycle tests. Nothing is injected, so the argv herdr.ts builds, the JSON
 * envelope it parses and the exit codes it branches on are all exercised.
 *
 * Surface emulated (the subset pi-setup calls; see docs/plans/pi-setup-v0.1.md
 * and `extensions/subagents/herdr.ts`):
 *
 *   pane split <id|--current> --direction right|down --ratio F --no-focus
 *              --cwd P [--env K=V]...      → {"result":{"pane":{"pane_id":"w1:p2"}}}
 *   pane run <pane> <command>              → records the command, agent "working"
 *   pane send-text <pane> <text>           → types into the pane's input buffer
 *   pane send-keys <pane> Enter            → submits the buffer, echoes "> <text>"
 *   pane read <pane> --lines N --format text → {"result":{"read":{"text":…}}}
 *   pane wait-output --regex R --lines N --timeout MS <pane>
 *                                          → {"result":{"matched_line":…}} or exit 1
 *   pane close <pane>                      → forgets the pane
 *   pane rename <pane> <label>             → sets the pane label
 *   pane list                              → {"result":{"panes":[…]}}
 *   pane report-agent <pane> --source S --agent A --state working|blocked|idle
 *                                          → sets the pane's reported agent state
 *   agent get <pane>                       → {"result":{"agent":{"agent_status":…}}}
 *
 * `pane report-agent` is not in the plan's list but `child.ts` calls it on
 * every lifecycle transition, so the fake has to answer it or the child's
 * state reports would silently fail.
 *
 * State lives in a JSON file so it survives between invocations (each call is
 * its own process). Two knobs:
 *
 *   HERDR_FAKE_STATE   path to the state file (default: a temp-dir file)
 *   HERDR_FAKE_RECORD  path to a JSONL record of every invocation, one object
 *                      per line: {"argv":[…],"cwd":"…","time":"…"}
 *
 * `--record <file>` is accepted anywhere in argv as the equivalent of
 * HERDR_FAKE_RECORD, so a caller can opt in per invocation.
 *
 * Tests drive a child by writing to the state file: appending a line to
 * `panes[<id>].output` is what a real child's terminal output would look like,
 * including the `__SUBAGENT_DONE_<code>__` completion sentinel. Helpers for
 * that live in `extensions/subagents/lifecycle.test.ts`.
 *
 * Nothing here talks to a terminal: a `pane run` is recorded, never executed.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Keep a pane's scrollback bounded, like a terminal would. */
const OUTPUT_LIMIT = 400;
/** How often `wait-output` re-reads the state file while it waits. */
const POLL_MS = 20;
/** Flags that take no value, so the next argv token is not their argument. */
const BOOLEAN_FLAGS = new Set(["--no-focus", "--current", "--json"]);

// ── State file ──

function statePath() {
	const explicit = (process.env.HERDR_FAKE_STATE ?? "").trim();
	return explicit || join(tmpdir(), "fake-herdr-state.json");
}

function makePane(paneId, cwd) {
	return {
		pane_id: paneId,
		label: "",
		cwd: cwd ?? process.cwd(),
		agent: null,
		agent_status: "idle",
		reported_by: null,
		input: "",
		last_command: null,
		output: [],
	};
}

function emptyState() {
	const panes = {};
	const current = (process.env.HERDR_PANE_ID ?? "").trim();
	let nextPane = 1;
	if (current) {
		// herdr itself always has a pane; the test process is "inside" it.
		panes[current] = makePane(current, process.cwd());
		nextPane = 2;
	}
	return { nextPane, panes };
}

function loadState() {
	const file = statePath();
	if (!existsSync(file)) {
		const fresh = emptyState();
		saveState(fresh);
		return fresh;
	}
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || typeof parsed.panes !== "object" || parsed.panes === null) {
			return emptyState();
		}
		if (!Number.isInteger(parsed.nextPane) || parsed.nextPane < 1) {
			parsed.nextPane = 1;
		}
		return parsed;
	} catch {
		// A half-written state file is the test's problem, not herdr's: start over
		// rather than crash the extension under test.
		return emptyState();
	}
}

function saveState(state) {
	const file = statePath();
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, JSON.stringify(state, null, 2));
	renameSync(tmp, file);
}

// ── Output ──

/** Success envelope: `{"id":…,"result":…}`, exit 0. */
function ok(id, result) {
	process.stdout.write(JSON.stringify({ id, result }) + "\n");
	return 0;
}

/** Error envelope on stdout, exit 1 — herdr prints diagnostics, not JSON, on stderr. */
function fail(code, message) {
	process.stdout.write(JSON.stringify({ id: "cli:error", error: { code, message } }) + "\n");
	return 1;
}

/** The pane fields herdr exposes to a listing or a split response. */
function paneView(pane) {
	return {
		pane_id: pane.pane_id,
		label: pane.label,
		cwd: pane.cwd,
		agent: pane.agent,
		agent_status: pane.agent_status,
	};
}

function appendOutput(pane, ...lines) {
	for (const line of lines) pane.output.push(line);
	if (pane.output.length > OUTPUT_LIMIT) {
		pane.output.splice(0, pane.output.length - OUTPUT_LIMIT);
	}
}

// ── argv parsing ──

/**
 * Split argv into positionals and a flag map. Repeatable flags keep every
 * value (`--env`); a boolean flag's value is `true`.
 */
function parseArgs(args) {
	const flags = {};
	const positionals = [];
	let i = 0;
	while (i < args.length) {
		const token = args[i];
		if (typeof token !== "string" || !token.startsWith("--")) {
			positionals.push(token);
			i += 1;
			continue;
		}
		if (BOOLEAN_FLAGS.has(token)) {
			flags[token] = true;
			i += 1;
			continue;
		}
		const value = args[i + 1];
		if (value === undefined) {
			flags[token] = true;
			i += 1;
			continue;
		}
		(flags[token] ??= []).push(value);
		i += 2;
	}
	return { flags, positionals };
}

function flagValue(flags, name) {
	const values = flags[name];
	return Array.isArray(values) ? values[0] : undefined;
}

function intFlag(flags, name, fallback) {
	const raw = flagValue(flags, name);
	const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/** Strip `--record <file>` out of argv and return the remaining args. */
function extractRecord(argv) {
	const args = [];
	let record = (process.env.HERDR_FAKE_RECORD ?? "").trim() || undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--record") {
			record = argv[i + 1] ?? record;
			i += 1;
			continue;
		}
		args.push(argv[i]);
	}
	return { args, record };
}

function recordInvocation(record, args) {
	if (!record) return;
	try {
		mkdirSync(dirname(record), { recursive: true });
		appendFileSync(
			record,
			JSON.stringify({ argv: args, cwd: process.cwd(), time: new Date().toISOString() }) + "\n",
		);
	} catch {
		// Recording is a test convenience; never fail a command over it.
	}
}

// ── pane subcommands ──

function paneSplit(args) {
	const { flags, positionals } = parseArgs(args);
	const state = loadState();

	const wantsCurrent = flags["--current"] === true;
	const source = wantsCurrent
		? (process.env.HERDR_PANE_ID ?? "").trim() || Object.keys(state.panes)[0]
		: positionals[0];
	if (!source || !state.panes[source]) {
		return fail("no_such_pane", `pane split: unknown source pane ${source ?? "(none)"}`);
	}

	const direction = flagValue(flags, "--direction") ?? "right";
	if (direction !== "right" && direction !== "down") {
		return fail("bad_direction", `pane split: unsupported direction ${direction}`);
	}

	const paneId = `w1:p${state.nextPane}`;
	state.nextPane += 1;
	const pane = makePane(paneId, flagValue(flags, "--cwd") ?? state.panes[source].cwd);
	for (const assignment of flags["--env"] ?? []) {
		const eq = String(assignment).indexOf("=");
		if (eq > 0) {
			(pane.env ??= {})[String(assignment).slice(0, eq)] = String(assignment).slice(eq + 1);
		}
	}
	state.panes[paneId] = pane;
	saveState(state);
	return ok("cli:pane:split", { type: "pane_info", pane: paneView(pane) });
}

function tabCreate(args) {
	const { flags } = parseArgs(args);
	const state = loadState();
	const paneId = `w1:p${state.nextPane}`;
	state.nextPane += 1;
	const pane = makePane(paneId, flagValue(flags, "--cwd") ?? process.cwd());
	for (const assignment of flags["--env"] ?? []) {
		const eq = String(assignment).indexOf("=");
		if (eq > 0) (pane.env ??= {})[String(assignment).slice(0, eq)] = String(assignment).slice(eq + 1);
	}
	state.panes[paneId] = pane;
	saveState(state);
	return ok("cli:tab:create", { type: "tab_created", root_pane: paneView(pane) });
}

function paneRun(args) {
	const { positionals } = parseArgs(args);
	const [paneId, ...rest] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane run: unknown pane ${paneId}`);

	// A real pane echoes the command line and its agent starts working. The
	// command text never matches the completion sentinel, because the launcher
	// echoes the sentinel with a `'$?'` placeholder, not a digit.
	const command = rest.join(" ");
	pane.last_command = command;
	pane.agent_status = "working";
	appendOutput(pane, `$ ${command}`);
	saveState(state);
	return ok("cli:pane:run", { type: "pane_run", pane: paneView(pane) });
}

function paneSendText(args) {
	const { positionals } = parseArgs(args);
	const [paneId, ...rest] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane send-text: unknown pane ${paneId}`);

	pane.input += rest.join(" ");
	saveState(state);
	return ok("cli:pane:send-text", { type: "pane_send", pane_id: paneId });
}

function paneSendKeys(args) {
	const { positionals } = parseArgs(args);
	const [paneId, ...keys] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane send-keys: unknown pane ${paneId}`);

	for (const key of keys) {
		if (key !== "Enter") continue;
		// Submitting a message starts a turn in the child.
		appendOutput(pane, `> ${pane.input}`);
		pane.input = "";
		pane.agent_status = "working";
	}
	saveState(state);
	return ok("cli:pane:send-keys", { type: "pane_send", pane_id: paneId });
}

function paneRead(args) {
	const { flags, positionals } = parseArgs(args);
	const [paneId] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane read: unknown pane ${paneId}`);

	const lines = Math.max(1, intFlag(flags, "--lines", 50));
	const text = pane.output.slice(-lines).join("\n");
	return ok("cli:pane:read", { type: "pane_read", read: { pane_id: paneId, text } });
}

async function paneWaitOutput(args) {
	const { flags, positionals } = parseArgs(args);
	const [paneId] = positionals;
	const pattern = flagValue(flags, "--regex");
	if (!pattern) return fail("usage", "pane wait-output: --regex is required");

	const window = Math.max(1, intFlag(flags, "--lines", 5));
	const timeout = Math.max(0, intFlag(flags, "--timeout", 1000));
	let matcher;
	try {
		matcher = new RegExp(pattern);
	} catch (error) {
		return fail("bad_regex", `pane wait-output: ${error?.message ?? String(error)}`);
	}

	const deadline = Date.now() + timeout;
	for (;;) {
		const pane = loadState().panes[paneId];
		if (!pane) return fail("no_such_pane", `pane wait-output: unknown pane ${paneId}`);
		const matched = pane.output.slice(-window).find((line) => matcher.test(line));
		if (matched !== undefined) {
			return ok("cli:pane:wait-output", { type: "output_matched", matched_line: matched });
		}
		if (Date.now() >= deadline) {
			return fail("timeout", `pane wait-output: no line matched ${pattern} in ${paneId}`);
		}
		await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
	}
}

function paneClose(args) {
	const { positionals } = parseArgs(args);
	const [paneId] = positionals;
	const state = loadState();
	if (!state.panes[paneId]) {
		return fail("no_such_pane", `pane close: unknown pane ${paneId}`);
	}
	delete state.panes[paneId];
	saveState(state);
	return ok("cli:pane:close", { type: "pane_closed", pane_id: paneId });
}

function paneRename(args) {
	const { positionals } = parseArgs(args);
	const [paneId, ...label] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane rename: unknown pane ${paneId}`);
	pane.label = label.join(" ");
	saveState(state);
	return ok("cli:pane:rename", { type: "pane_info", pane: paneView(pane) });
}

function paneList() {
	const state = loadState();
	const panes = Object.values(state.panes).map(paneView);
	return ok("cli:pane:list", { type: "pane_list", panes });
}

function paneReportAgent(args) {
	const { flags, positionals } = parseArgs(args);
	const [paneId] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `pane report-agent: unknown pane ${paneId}`);

	const stateName = flagValue(flags, "--state");
	if (!stateName) return fail("usage", "pane report-agent: --state is required");
	pane.agent = flagValue(flags, "--agent") ?? pane.agent;
	pane.agent_status = stateName;
	pane.reported_by = flagValue(flags, "--source") ?? pane.reported_by;
	saveState(state);
	return ok("cli:pane:report-agent", { type: "agent_reported", pane: paneView(pane) });
}

// ── agent subcommands ──

function agentGet(args) {
	const { positionals } = parseArgs(args);
	const [paneId] = positionals;
	const state = loadState();
	const pane = state.panes[paneId];
	if (!pane) return fail("no_such_pane", `agent get: unknown pane ${paneId}`);
	return ok("cli:agent:get", { type: "agent_get", agent: paneView(pane) });
}

// ── entry point ──

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(argv) {
	const { args, record } = extractRecord(argv);
	recordInvocation(record, args);

	const [group, verb, ...rest] = args;

	if (group === "tab" && verb === "create") return tabCreate(rest);

	if (group === "pane") {
		switch (verb) {
			case "split":
				return paneSplit(rest);
			case "run":
				return paneRun(rest);
			case "send-text":
				return paneSendText(rest);
			case "send-keys":
				return paneSendKeys(rest);
			case "read":
				return paneRead(rest);
			case "wait-output":
				return paneWaitOutput(rest);
			case "close":
				return paneClose(rest);
			case "rename":
				return paneRename(rest);
			case "list":
				return paneList();
			case "report-agent":
				return paneReportAgent(rest);
			default:
				return fail("usage", `unknown pane command: ${verb ?? "(none)"}`);
		}
	}

	if (group === "agent" && verb === "get") {
		return agentGet(rest);
	}

	return fail("usage", `unknown command: ${args.join(" ") || "(none)"}`);
}

process.exitCode = await main(process.argv.slice(2));
