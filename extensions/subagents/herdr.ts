/**
 * herdr surface layer — the only terminal multiplexer this extension supports.
 *
 * This module exports the same contract as pi-interactive-subagents'
 * `subagents/tmux.ts`, so the subagent tools (`index.ts`) need nothing more
 * than an import swap:
 *
 *   create/split a pane, type a command into it, read its output, close it,
 *   and poll for exit.
 *
 * Keeping every herdr invocation in one file means `index.ts` stays testable
 * without herdr running. All invocations go through the single injectable
 * {@link HerdrRunner}, so tests assert argv without herdr being installed.
 *
 * Panes are identified by herdr pane ids (e.g. `w1:p2`). Splits target the
 * parent pi's pane (`$HERDR_PANE_ID`) so they follow the agent rather than the
 * user's focus.
 *
 * Differences from the tmux version, and why:
 * - herdr only splits `right`/`down`; `left`/`up` are mapped onto those.
 * - herdr returns JSON, so ids and state are parsed rather than screen-scraped
 *   (`pane split` → `.result.pane.pane_id`, `pane read` → `.result.read.text`,
 *   `pane list` → `result.panes[].agent_status`).
 * - `pollForExit` waits on `pane wait-output --regex` for the completion
 *   sentinel instead of re-reading the screen every tick, and uses `pane list`
 *   for liveness. A pane whose agent is `idle`/`done` after having been seen
 *   `working` is a clean completion, not a crash.
 *
 * Failure policy: herdr missing or failing must never take the parent down.
 * Every operation that can express failure with its own return type degrades
 * (empty string, no-op, `undefined`, `false`). Only {@link createSurfaceSplit}
 * throws, because a surface it cannot create has no id to return; it throws
 * {@link HerdrUnavailableError} so callers can render {@link muxSetupHint}.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { CARD_ROWS } from "./card.ts";
import { Column, heightsOf } from "./column.ts";

const execFileAsync = promisify(execFile);

// ── Runner ──

/** Result of one herdr CLI invocation. Never a thrown exception. */
export interface HerdrExec {
	/** True only when herdr exited 0. */
	ok: boolean;
	/** Process exit status, or -1 when herdr could not be spawned at all. */
	code: number;
	stdout: string;
	stderr: string;
}

export interface HerdrRunOptions {
	/** Kill herdr after this many milliseconds. */
	timeoutMs?: number;
}

/**
 * The one seam every herdr call goes through. `sync` backs the surface
 * primitives (whose signatures are inherited from the tmux version); `async`
 * backs polling, so a waiting `pane wait-output` does not block the parent's
 * event loop.
 */
export interface HerdrRunner {
	sync(argv: readonly string[], options?: HerdrRunOptions): HerdrExec;
	async(argv: readonly string[], options?: HerdrRunOptions): Promise<HerdrExec>;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function failedExec(stderr: string, code = -1): HerdrExec {
	return { ok: false, code, stdout: "", stderr };
}

function execCodeOf(error: unknown): number {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "number" ? code : -1;
}

/** `HERDR_BIN_PATH` lets tests and the lifecycle harness point at a fake. */
function runnerBinary(): string {
	return process.env.HERDR_BIN_PATH?.trim() || "herdr";
}

/** Default runner: real herdr, from `HERDR_BIN_PATH` or `PATH`. */
export const defaultHerdrRunner: HerdrRunner = {
	sync(argv, options) {
		const result = spawnSync(runnerBinary(), [...argv], {
			encoding: "utf8",
			timeout: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		});
		if (result.error) {
			return failedExec(result.error.message);
		}
		return {
			ok: result.status === 0,
			code: result.status ?? -1,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
		};
	},
	async async(argv, options) {
		try {
			const { stdout, stderr } = await execFileAsync(runnerBinary(), [...argv], {
				encoding: "utf8",
				timeout: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				maxBuffer: 8 * 1024 * 1024,
			});
			return { ok: true, code: 0, stdout: stdout ?? "", stderr: stderr ?? "" };
		} catch (error) {
			const failure = error as { stdout?: string; stderr?: string; message?: string };
			return failedExec(failure.stderr ?? failure.message ?? String(error), execCodeOf(error));
		}
	},
};

let activeRunner: HerdrRunner = defaultHerdrRunner;

/**
 * Install a test runner (or `null` to restore the real one). A partial runner
 * keeps the default for the half it does not provide.
 */
export function setHerdrRunner(next: Partial<HerdrRunner> | null): void {
	activeRunner = next ? { ...defaultHerdrRunner, ...next } : defaultHerdrRunner;
}

export function getHerdrRunner(): HerdrRunner {
	return activeRunner;
}

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
	const cached = commandAvailability.get(command);
	if (cached !== undefined) {
		return cached;
	}

	const result = spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
	const available = result.status === 0;

	commandAvailability.set(command, available);
	return available;
}

/**
 * Absolute path to the herdr binary, or `undefined` when it cannot be
 * resolved. `HERDR_BIN_PATH` (set by herdr itself, and by the test harness)
 * wins over a `PATH` lookup.
 */
export function resolveHerdrBinary(): string | undefined {
	const explicit = process.env.HERDR_BIN_PATH?.trim();
	if (explicit) {
		return existsSync(explicit) || hasCommand(explicit) ? explicit : undefined;
	}
	return hasCommand("herdr") ? "herdr" : undefined;
}

/**
 * True when running inside a herdr pane with the herdr binary available.
 * herdr sets `HERDR_ENV=1` and `HERDR_PANE_ID` in every pane it manages.
 */
export function isHerdrAvailable(): boolean {
	return (
		process.env.HERDR_ENV === "1" &&
		(process.env.HERDR_PANE_ID ?? "").trim() !== "" &&
		resolveHerdrBinary() !== undefined
	);
}

/** Contract name inherited from the tmux version. */
export function isMuxAvailable(): boolean {
	return isHerdrAvailable();
}

export function muxSetupHint(): string {
	return "Start pi inside a herdr pane (run `herdr`, then `pi` in that pane); herdr sets HERDR_ENV=1 and HERDR_PANE_ID for you.";
}

/** Thrown when a surface cannot be created because herdr is unavailable. */
export class HerdrUnavailableError extends Error {
	constructor(message = `herdr is required for subagents. ${muxSetupHint()}`) {
		super(message);
		this.name = "HerdrUnavailableError";
	}
}

function requireHerdr(): void {
	if (!isHerdrAvailable()) {
		throw new HerdrUnavailableError();
	}
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
	return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── JSON parsing ──

/** herdr agent lifecycle states, as reported by `pane list` / `agent get`. */
export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/**
 * Parse the CLI envelope (`{"id":"cli:pane:list","result":{…}}`). Returns
 * `undefined` for anything that is not a JSON object — herdr also prints
 * non-JSON diagnostics, and a missing binary prints nothing at all.
 */
export function parseHerdrEnvelope(stdout: string): Record<string, unknown> | undefined {
	const trimmed = stdout.trim();
	if (trimmed === "") {
		return undefined;
	}
	try {
		const parsed = asRecord(JSON.parse(trimmed) as unknown);
		return asRecord(parsed?.result) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function resultOf(stdout: string): Record<string, unknown> | undefined {
	const envelope = parseHerdrEnvelope(stdout);
	return asRecord(envelope?.result);
}

/** Pane id from a `pane split` response (`.result.pane.pane_id`). */
export function parsePaneId(stdout: string): string | undefined {
	const pane = asRecord(resultOf(stdout)?.pane);
	const id = pane?.pane_id;
	return typeof id === "string" && id !== "" ? id : undefined;
}

/** Screen text from a `pane read` response (`.result.read.text`). */
export function parseScreenText(stdout: string): string {
	const text = asRecord(resultOf(stdout)?.read)?.text;
	return typeof text === "string" ? text : "";
}

/** Agent state from an `agent get` response (`.result.agent.agent_status`). */
export function parseAgentStatus(stdout: string): AgentStatus | undefined {
	const status = asRecord(resultOf(stdout)?.agent)?.agent_status;
	return isAgentStatus(status) ? status : undefined;
}

export interface PaneState {
	/** False when `pane list` no longer knows the pane (closed or crashed). */
	present: boolean;
	status?: AgentStatus;
	agent?: string;
	cwd?: string;
}

/** Pane liveness and agent state from a `pane list` response. */
export function parsePaneState(stdout: string, paneId: string): PaneState {
	const panes = resultOf(stdout)?.panes;
	if (!Array.isArray(panes)) {
		return { present: false };
	}
	for (const entry of panes) {
		const pane = asRecord(entry);
		if (pane?.pane_id !== paneId) {
			continue;
		}
		const status = isAgentStatus(pane.agent_status) ? pane.agent_status : undefined;
		return {
			present: true,
			status,
			agent: typeof pane.agent === "string" ? pane.agent : undefined,
			cwd: typeof pane.cwd === "string" ? pane.cwd : undefined,
		};
	}
	return { present: false };
}

/** Matched line from a `pane wait-output` response. */
export function parseMatchedLine(stdout: string): string | undefined {
	const line = resultOf(stdout)?.matched_line;
	return typeof line === "string" ? line : undefined;
}

function isAgentStatus(value: unknown): value is AgentStatus {
	return value === "idle" || value === "working" || value === "blocked" || value === "done" || value === "unknown";
}

// ── Argv builders (pure, so tests can assert them directly) ──

const SPLIT_RATIO = 0.5;

/** herdr splits `right` or `down` only; the tmux directions fold onto those. */
function herdrDirection(direction: "left" | "right" | "up" | "down"): "right" | "down" {
	return direction === "left" || direction === "right" ? "right" : "down";
}

export interface SplitOptions {
	/** Fraction of the source pane the new pane takes. Defaults to 0.5. */
	ratio?: number;
	/** Working directory for the new pane's shell. Defaults to the parent's. */
	cwd?: string;
	/** Extra environment for the launched shell (`--env KEY=VALUE`). */
	env?: Record<string, string>;
}

export function splitArgs(
	direction: "left" | "right" | "up" | "down",
	fromSurface?: string,
	options?: SplitOptions,
): string[] {
	const argv = ["pane", "split", fromSurface ?? "--current"];
	argv.push("--direction", herdrDirection(direction));
	argv.push("--ratio", String(options?.ratio ?? SPLIT_RATIO));
	argv.push("--no-focus");
	argv.push("--cwd", options?.cwd ?? process.cwd());
	for (const [key, value] of Object.entries(options?.env ?? {})) {
		argv.push("--env", `${key}=${value}`);
	}
	return argv;
}

export function sendTextArgs(surface: string, command: string): string[] {
	return ["pane", "send-text", surface, command];
}

export function sendEnterArgs(surface: string): string[] {
	return ["pane", "send-keys", surface, "Enter"];
}

/**
 * `pane run` types command text and submits it in one call, so the command is
 * passed as a single argument: the exact text herdr should type.
 */
export function runArgs(surface: string, command: string): string[] {
	return ["pane", "run", surface, command];
}

export function readArgs(surface: string, lines: number): string[] {
	return ["pane", "read", surface, "--lines", String(Math.max(1, lines)), "--format", "text"];
}

export function closeArgs(surface: string): string[] {
	return ["pane", "close", surface];
}

export function waitOutputArgs(surface: string, pattern: string, lines: number, timeoutMs: number): string[] {
	return [
		"pane",
		"wait-output",
		"--regex",
		pattern,
		"--lines",
		String(Math.max(1, lines)),
		"--timeout",
		String(Math.max(0, Math.floor(timeoutMs))),
		surface,
	];
}

export function paneListArgs(): string[] {
	return ["pane", "list"];
}

export function agentGetArgs(surface: string): string[] {
	return ["agent", "get", surface];
}

// ── Surface primitives ──

/** The stack of subagent panes beside the parent (see `column.ts`). */
const column = new Column();

/** Test hook: forget the tracked column. */
export function __resetColumnForTest(): void {
	column.reset();
}

/** The column, for tests that assert its tracked panes and mode. */
export function __columnForTest(): Column {
	return column;
}

/** Optional cap on column panes (`PI_SUBAGENT_MAX_VISIBLE`); unset means "as many as fit". */
function maxColumnPanes(): number {
	const raw = Number.parseInt(process.env.PI_SUBAGENT_MAX_VISIBLE ?? "", 10);
	return Number.isFinite(raw) && raw >= 0 ? raw : Number.POSITIVE_INFINITY;
}

/** Pane ids herdr still knows, or undefined when the listing failed. */
function livePaneIds(): Set<string> | undefined {
	const exec = getHerdrRunner().sync(paneListArgs());
	if (!exec.ok) return undefined;
	const panes = resultOf(exec.stdout)?.panes;
	if (!Array.isArray(panes)) return undefined;
	const ids = new Set<string>();
	for (const entry of panes) {
		const id = asRecord(entry)?.pane_id;
		if (typeof id === "string") ids.add(id);
	}
	return ids;
}

/**
 * Create a surface for a subagent. Layout (`PI_SUBAGENT_LAYOUT`):
 * - `column` (default): subagents stack in a column to the right of the
 *   parent, as many as fit at {@link CARD_ROWS} rows each. Each new one splits
 *   the tallest pane and the column is then re-balanced (`column.ts`). Only when
 *   the column is full does a subagent open as a background tab (still in
 *   herdr's tab bar with its state).
 * - `tabs`: every subagent gets a background tab.
 * - `split`: every subagent splits right off the parent (the original behaviour).
 *
 * Returns the new pane id (e.g. `w1:p2`).
 */
export function createSurface(name: string): string {
	const layout = process.env.PI_SUBAGENT_LAYOUT;
	if (layout === "split") {
		return createSurfaceSplit(name, "right", process.env.HERDR_PANE_ID);
	}
	if (layout !== "tabs") {
		requireHerdr();
		const live = livePaneIds();
		if (live) column.panes = column.panes.filter((id) => live.has(id));

		if (column.panes.length === 0) {
			// The parent keeps COLUMN_PARENT_RATIO of the width; the column takes the rest.
			const pane = createSurfaceSplit(name, "right", process.env.HERDR_PANE_ID, { ratio: COLUMN_PARENT_RATIO });
			column.add(pane);
			column.watch();
			return pane;
		}

		const source = splitSourceInColumn(column.panes);
		if (source && column.panes.length < maxColumnPanes()) {
			const pane = createSurfaceSplit(name, "down", source);
			column.add(pane);
			void column.reconcile();
			return pane;
		}
	}
	return createTab(name);
}

/** Share of the screen width the parent keeps when the column opens. herdr's split ratio is the source pane's share. */
const COLUMN_PARENT_RATIO = 0.6;

/**
 * The pane to split for the next subagent: the tallest in the column, provided
 * the column still has room for one more card-sized pane. `undefined` when it
 * does not (or when herdr's layout could not be read).
 */
function splitSourceInColumn(panes: readonly string[]): string | undefined {
	const exec = getHerdrRunner().sync(["pane", "layout", "--pane", panes[0]]);
	if (!exec.ok) return undefined;
	const heights = heightsOf(resultOf(exec.stdout));
	let total = 0;
	let tallest: string | undefined;
	let tallestHeight = -1;
	for (const pane of panes) {
		const height = heights.get(pane);
		if (height === undefined) continue;
		total += height;
		if (height > tallestHeight) {
			tallest = pane;
			tallestHeight = height;
		}
	}
	return tallest !== undefined && Math.floor(total / CARD_ROWS) > panes.length ? tallest : undefined;
}

function createTab(name: string): string {
	requireHerdr();
	const exec = getHerdrRunner().sync(tabCreateArgs(name));
	if (!exec.ok) {
		throw new Error(`herdr tab create failed: ${exec.stderr.trim() || `exit ${exec.code}`}`);
	}
	const pane = asRecord(resultOf(exec.stdout)?.root_pane);
	const id = pane?.pane_id;
	if (typeof id !== "string" || id === "") {
		throw new Error(`Unexpected herdr tab create output: ${exec.stdout.trim() || "(empty)"}`);
	}
	return id;
}

/** `herdr tab create` argv: unfocused, in the parent's workspace and cwd. */
export function tabCreateArgs(label: string): string[] {
	const argv = ["tab", "create", "--no-focus", "--label", label, "--cwd", process.cwd()];
	const workspace = process.env.HERDR_WORKSPACE_ID;
	if (workspace) argv.push("--workspace", workspace);
	return argv;
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `w1:p2`).
 *
 * Throws {@link HerdrUnavailableError} when herdr is not usable — the caller
 * has no surface id to work with in that case, and `index.ts` already gates on
 * `isMuxAvailable()` before getting here.
 */
export function createSurfaceSplit(
	name: string,
	direction: "left" | "right" | "up" | "down",
	fromSurface?: string,
	options?: SplitOptions,
): string {
	void name;
	requireHerdr();

	const exec = getHerdrRunner().sync(splitArgs(direction, fromSurface, options));
	if (!exec.ok) {
		throw new Error(`herdr pane split failed: ${exec.stderr.trim() || `exit ${exec.code}`}`);
	}

	const paneId = parsePaneId(exec.stdout);
	if (!paneId) {
		throw new Error(`Unexpected herdr pane split output: ${exec.stdout.trim() || "(empty)"}`);
	}
	return paneId;
}

/**
 * Send a command string to a pane and execute it. `send-text` is literal, so
 * special characters are not interpreted as keys; Enter is a separate call,
 * matching the tmux version.
 *
 * Best-effort: a dead pane or missing herdr is a no-op, and `pollForExit`
 * reports the failure.
 */
export function sendCommand(surface: string, command: string): void {
	const runner = getHerdrRunner();
	if (!runner.sync(sendTextArgs(surface, command)).ok) {
		return;
	}
	runner.sync(sendEnterArgs(surface));
}

/**
 * Send a long command to a pane by writing it to a script file first, then
 * handing the file to `pane run`. This avoids terminal line-wrapping issues
 * that break commands exceeding the pane's column width.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export function sendLongCommand(
	surface: string,
	command: string,
	options?: { scriptPath?: string; scriptPreamble?: string },
): string {
	const scriptPath =
		options?.scriptPath ??
		join(
			tmpdir(),
			"pi-subagent-scripts",
			`cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
		);
	mkdirSync(dirname(scriptPath), { recursive: true });

	const scriptParts = ["#!/bin/bash"];
	if (options?.scriptPreamble) {
		scriptParts.push(options.scriptPreamble.trimEnd());
	}
	scriptParts.push(command);

	writeFileSync(scriptPath, scriptParts.join("\n") + "\n", { mode: 0o755 });

	getHerdrRunner().sync(runArgs(surface, `bash ${shellEscape(scriptPath)}`));
	return scriptPath;
}

/** Read the recent output of a pane (sync). Returns "" when unavailable. */
export function readScreen(surface: string, lines = 50): string {
	const exec = getHerdrRunner().sync(readArgs(surface, lines));
	return exec.ok ? parseScreenText(exec.stdout) : "";
}

/** Read the recent output of a pane (async). Returns "" when unavailable. */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
	const exec = await getHerdrRunner().async(readArgs(surface, lines));
	return exec.ok ? parseScreenText(exec.stdout) : "";
}

/** Close a pane. Best-effort: an already-closed pane is not an error. */
export function closeSurface(surface: string): void {
	getHerdrRunner().sync(closeArgs(surface));
}

// ── Liveness / output waiting ──

/** Completion sentinel echoed by the spawn command (`echo '__SUBAGENT_DONE_'$?'__'`). */
export const SENTINEL_PATTERN = "__SUBAGENT_DONE_([0-9]+)__";

const SENTINEL_MATCH = /__SUBAGENT_DONE_(\d+)__/;

/** Exit code encoded in a sentinel line, or `undefined` when absent. */
export function sentinelExitCode(line: string): number | undefined {
	const match = line.match(SENTINEL_MATCH);
	if (!match) {
		return undefined;
	}
	const code = Number.parseInt(match[1], 10);
	return Number.isFinite(code) ? code : undefined;
}

export interface WaitForOutputOptions {
	/** How many recent lines to search. Defaults to 5 (the sentinel's window). */
	lines?: number;
	/** Give up after this many milliseconds. Defaults to 1000. */
	timeoutMs?: number;
}

/**
 * Wait for a regex to appear in a pane's output. Resolves to the matched line,
 * or `undefined` on timeout/failure. `pane wait-output` searches existing
 * output first, so a sentinel already on screen matches immediately.
 */
export async function waitForOutput(
	surface: string,
	pattern: string,
	options?: WaitForOutputOptions,
): Promise<string | undefined> {
	const lines = options?.lines ?? 5;
	const timeoutMs = options?.timeoutMs ?? 1000;
	const exec = await getHerdrRunner().async(waitOutputArgs(surface, pattern, lines, timeoutMs), {
		timeoutMs: timeoutMs + 5000,
	});
	return exec.ok ? parseMatchedLine(exec.stdout) : undefined;
}

/**
 * Pane liveness and agent state via `pane list`. Returns `undefined` when the
 * probe itself failed (herdr missing or erroring), which is not evidence that
 * the pane is gone.
 */
export async function readPaneState(surface: string): Promise<PaneState | undefined> {
	const exec = await getHerdrRunner().async(paneListArgs());
	return exec.ok ? parsePaneState(exec.stdout, surface) : undefined;
}

/** Agent state for a pane via `agent get`, or `undefined` when unknown. */
export async function readAgentState(surface: string): Promise<AgentStatus | undefined> {
	const exec = await getHerdrRunner().async(agentGetArgs(surface));
	return exec.ok ? parseAgentStatus(exec.stdout) : undefined;
}

// ── Exit polling ──

export interface PollResult {
	/** How the subagent exited */
	reason: "done" | "sentinel" | "error";
	/** Shell exit code (from sentinel). 0 for file-based exits. */
	exitCode: number;
	/** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
	errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in the
 * child's `agent_end` handler). Centralized so both the fast and slow paths in
 * `pollForExit` decode the payload the same way. Clean completions write no
 * sidecar and are detected via the completion sentinel instead.
 *
 * Note: `ask_question` does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file.
 */
export function interpretExitSidecar(data: unknown): PollResult {
	const record = asRecord(data);
	if (record?.type === "error") {
		const raw = record.errorMessage;
		const errorMessage =
			typeof raw === "string" && raw.trim() !== ""
				? raw
				: "Subagent exited with stopReason=error (no errorMessage in sidecar).";
		return { reason: "error", exitCode: 1, errorMessage };
	}
	return { reason: "done", exitCode: 0 };
}

export const __pollForExitTest__ = { interpretExitSidecar };

/** Read and consume `${sessionFile}.exit`, if present. */
function readExitSidecar(sessionFile?: string): PollResult | undefined {
	if (!sessionFile) {
		return undefined;
	}
	const exitFile = `${sessionFile}.exit`;
	try {
		if (!existsSync(exitFile)) {
			return undefined;
		}
		const data: unknown = JSON.parse(readFileSync(exitFile, "utf-8"));
		rmSync(exitFile, { force: true });
		return interpretExitSidecar(data);
	} catch {
		return undefined;
	}
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error("Aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		function onAbort() {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export interface PollForExitOptions {
	/** Tick length in milliseconds: the `pane wait-output` timeout. */
	interval: number;
	sessionFile?: string;
	sentinelFile?: string;
	onTick?: (elapsed: number) => void;
}

/**
 * Poll until the subagent exits.
 *
 * Per tick: check the `.exit` sidecar (error path) and the optional sentinel
 * file, then `pane wait-output --regex` for the completion sentinel — herdr
 * searches existing output first, so this replaces the tmux version's screen
 * scraping. If nothing matched, `pane list` answers liveness: a pane that is
 * gone without a sentinel is an error, and a pane whose agent is `idle`/`done`
 * after having been seen `working` (a clean `agent_settled`) is a completion,
 * not a crash.
 */
export async function pollForExit(
	surface: string,
	signal: AbortSignal,
	options: PollForExitOptions,
): Promise<PollResult> {
	const start = Date.now();
	let sawActivity = false;

	for (;;) {
		if (signal.aborted) {
			throw new Error("Aborted while waiting for subagent to finish");
		}

		// Fast path: the `.exit` sidecar written by the child's error path.
		const sidecar = readExitSidecar(options.sessionFile);
		if (sidecar) {
			return sidecar;
		}

		// Sentinel file (written by a plugin Stop hook, claude path only).
		if (options.sentinelFile) {
			try {
				if (existsSync(options.sentinelFile)) {
					return { reason: "sentinel", exitCode: 0 };
				}
			} catch {}
		}

		// Wait for the completion sentinel in the pane's output.
		const tickStart = Date.now();
		const matched = await waitForOutput(surface, SENTINEL_PATTERN, {
			lines: 5,
			timeoutMs: options.interval,
		});
		if (matched !== undefined) {
			return { reason: "sentinel", exitCode: sentinelExitCode(matched) ?? 0 };
		}

		// Nothing matched: ask herdr whether the pane is still there and what
		// its agent is doing.
		const pane = await readPaneState(surface);
		if (pane && !pane.present) {
			const late = readExitSidecar(options.sessionFile);
			if (late) {
				return late;
			}
			return {
				reason: "error",
				exitCode: 1,
				errorMessage: `Pane ${surface} disappeared before the subagent reported completion.`,
			};
		}

		if (pane?.status === "working" || pane?.status === "blocked") {
			sawActivity = true;
		}
		if (sawActivity && (pane?.status === "idle" || pane?.status === "done")) {
			// A clean agent_settled leaves the agent idle. That is completion.
			return { reason: "done", exitCode: 0 };
		}

		options.onTick?.(Math.floor((Date.now() - start) / 1000));

		const remaining = options.interval - (Date.now() - tickStart);
		if (remaining > 0) {
			await sleepAbortable(remaining, signal);
		}
	}
}
