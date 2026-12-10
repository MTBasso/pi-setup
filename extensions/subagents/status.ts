/**
 * Subagent status widget: a small box, one row per subagent, drawn from the
 * in-memory registry that `index.ts` owns.
 *
 * Ported from pi-interactive-subagents' `subagents/status.ts` (513 lines) and
 * deliberately much smaller. The donor derived a four-way phase
 * (`starting|active|waiting|stalled`) by watching an activity file and
 * re-reading the pane's screen every tick, because tmux knew nothing about the
 * process inside it. herdr does: a pane reports its agent's state
 * (`working|blocked|idle|done|unknown`), so all this module has to do is
 * format what the parent already knows — name, agent, elapsed time, state and
 * the last tool the child called.
 *
 * Two facts herdr does not report, and where they come from instead:
 * - `waiting` is the parent's own knowledge: the child parked on
 *   `ask_question` and is waiting for a `subagent_message` reply. herdr cannot
 *   tell that apart from a permission prompt, so a local `waiting` outranks a
 *   probed `blocked`/`idle` (see {@link mergeProbedState}).
 * - the last tool in flight is only in the child's own session transcript, so
 *   {@link readLastTool} tail-reads it (bounded, structured JSON — no screen
 *   scraping).
 *
 * {@link renderStatus} is pure, so a snapshot test can pin the exact box. The
 * only I/O here is {@link readPaneStates} (one `pane list` for every running
 * subagent) and {@link readLastTool}; both degrade to "unknown" instead of
 * throwing, because a status widget must never take the parent down.
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getHerdrRunner, paneListArgs, parsePaneState, type PaneState } from "./herdr.ts";

// ── Model ──

/**
 * Where a subagent is, as far as the parent can tell. `starting` until the
 * first probe answers, `waiting` while parked on `ask_question`, `gone` when
 * the pane vanished before its result arrived.
 */
export type SubagentState =
	| "starting"
	| "working"
	| "waiting"
	| "blocked"
	| "idle"
	| "done"
	| "failed"
	| "gone"
	| "unknown";

/** One row of the widget. `index.ts` builds these from its running/finished lists. */
export interface StatusEntry {
	name: string;
	agent?: string;
	/** Epoch ms the run started. */
	startTime: number;
	/** Defaults to `starting`: the parent has not probed the pane yet. */
	state?: SubagentState;
	/** Last tool the child called, when the session tail shows one. */
	lastTool?: string;
	/** Set once the subagent exited; freezes the elapsed clock. */
	endTime?: number;
	/** Shell exit code, for a finished entry. */
	exitCode?: number;
}

const GLYPH: Record<SubagentState, string> = {
	starting: "◌",
	working: "⟳",
	waiting: "?",
	blocked: "!",
	idle: "…",
	done: "✓",
	failed: "✗",
	gone: "✗",
	unknown: "·",
};

/** Longest name shown in a row before it is truncated for the terminal. */
export const MAX_NAME_LENGTH = 72;

// ── Formatting (pure) ──

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/** Colours the frame; the widget passes the theme accent, this is the fallback outside a theme. */
export type Accent = (text: string) => string;
const DEFAULT_ACCENT: Accent = (text) => `${ACCENT}${text}${RST}`;

/** `MM:SS`, or `H:MM:SS` past an hour. Negative deltas clamp to `00:00`. */
export function formatElapsed(startTime: number, endTime?: number, now = Date.now()): string {
	const end = endTime ?? now;
	const seconds = Math.max(0, Math.floor((end - startTime) / 1000));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const rest = seconds % 60;
	const mmss = `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
	return hours > 0 ? `${hours}:${mmss}` : mmss;
}

/** What the row says about the state: `working`, `done (exit 1)`, … */
export function stateLabel(entry: StatusEntry): string {
	const state = entry.state ?? "starting";
	if (entry.endTime !== undefined && state !== "done" && state !== "failed" && state !== "gone") {
		// A finished entry always reads as finished, whatever the last probe said.
		return entry.exitCode ? `failed (exit ${entry.exitCode})` : "done";
	}
	if (state === "failed") return `failed (exit ${entry.exitCode ?? 1})`;
	return state;
}

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number, a: Accent): string {
	if (width <= 0) return "";
	if (width === 1) return a("│");

	// width = total visible chars for the whole line including │ and │
	const contentWidth = Math.max(0, width - 2);
	const rightVis = visibleWidth(right);

	// If the right chunk alone is too wide, preserve it in compact form rather
	// than overflowing the terminal.
	if (rightVis >= contentWidth) {
		const truncRight = truncateToWidth(right, contentWidth);
		const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
		return `${a("│")}${truncRight}${" ".repeat(rightPad)}${a("│")}`;
	}

	const maxLeft = Math.max(0, contentWidth - rightVis);
	const truncLeft = truncateToWidth(left, maxLeft);
	const leftVis = visibleWidth(truncLeft);
	const pad = Math.max(0, contentWidth - leftVis - rightVis);
	return `${a("│")}${truncLeft}${" ".repeat(pad)}${right}${a("│")}`;
}

/** Build the bordered top line: ╭─ Title ──── info ─╮ (all chars inside `width`). */
function borderTop(title: string, info: string, width: number, a: Accent): string {
	if (width <= 0) return "";
	if (width === 1) return a("╭");

	const inner = Math.max(0, width - 2); // inside ╭ and ╮
	const titlePart = `─ ${title} `;
	const infoPart = ` ${info} ─`;
	// A narrow terminal drops the count rather than cutting it mid-word.
	const content =
		inner >= titlePart.length + infoPart.length
			? `${titlePart}${"─".repeat(inner - titlePart.length - infoPart.length)}${infoPart}`
			: titlePart.slice(0, inner).padEnd(inner, "─");
	return a(`╭${content}╮`);
}

/** Build the bordered bottom line: ╰──────────────────╯ */
function borderBottom(width: number, a: Accent): string {
	if (width <= 0) return "";
	if (width === 1) return a("╰");

	const inner = Math.max(0, width - 2);
	return a(`╰${"─".repeat(inner)}╯`);
}

/** Room (visible chars) the name needs before a right-hand label is worth showing. */
const MIN_LEFT_CHARS = 12;

/** One row: glyph, elapsed, name (agent) on the left; state · tool on the right. */
function renderRow(entry: StatusEntry, width: number, now: number, a: Accent): string {
	const state = entry.state ?? "starting";
	const glyph = GLYPH[state] ?? GLYPH.unknown;
	const elapsed = formatElapsed(entry.startTime, entry.endTime, now);
	const name = entry.name.length > MAX_NAME_LENGTH ? `${entry.name.slice(0, MAX_NAME_LENGTH - 1)}…` : entry.name;
	const agentTag = entry.agent ? ` (${entry.agent})` : "";
	const left = ` ${glyph} ${elapsed}  ${name}${agentTag}`;
	return borderLine(left, rightChunk(entry, width), width, a);
}

/**
 * Narrow terminals: the name matters more than the state label. Prefer
 * `state · tool`, fall back to `state`, and drop both when even that would
 * squeeze the name out of the row — the glyph still carries the state.
 */
function rightChunk(entry: StatusEntry, width: number): string {
	const label = stateLabel(entry);
	const withTool = entry.lastTool ? ` ${label} · ${entry.lastTool} ` : undefined;
	const labelOnly = ` ${label} `;
	const contentWidth = Math.max(0, width - 2);

	if (withTool && contentWidth - visibleWidth(withTool) >= MIN_LEFT_CHARS) return withTool;
	if (contentWidth - visibleWidth(labelOnly) >= MIN_LEFT_CHARS) return labelOnly;
	return "";
}

/**
 * Render the whole widget. Pure: same entries + width + clock, same lines.
 *
 * Empty is still a valid box (`0 running`, no rows) so the caller decides when
 * to hide the widget; `index.ts` hides it when there is nothing to show.
 */
export function renderStatus(
	entries: readonly StatusEntry[],
	width: number,
	now = Date.now(),
	accent: Accent = DEFAULT_ACCENT,
): string[] {
	if (width <= 0) return [];

	const finished = entries.filter((entry) => entry.endTime !== undefined);
	const running = entries.filter((entry) => entry.endTime === undefined);
	const info = finished.length
		? `${running.length} running · ${finished.length} done`
		: `${running.length} running`;

	const lines = [borderTop("Subagents", info, width, accent)];
	for (const entry of entries) lines.push(renderRow(entry, width, now, accent));
	lines.push(borderBottom(width, accent));
	return lines;
}

// ── State from herdr ──

/** Map one `pane list` entry onto a widget state. */
export function paneStateToStatus(state: PaneState): SubagentState {
	if (!state.present) return "gone";
	switch (state.status) {
		case "working":
			return "working";
		case "blocked":
			return "blocked";
		case "idle":
			return "idle";
		case "done":
			return "done";
		default:
			return "unknown";
	}
}

/**
 * Fold a fresh probe into the state the parent already had.
 *
 * A local `waiting` (the child parked on `ask_question`) outranks herdr's
 * `blocked`/`idle`, because herdr cannot tell an answered question from a
 * permission prompt and the parent can. A `working` report means the child
 * picked its work back up, so it always wins.
 */
export function mergeProbedState(previous: SubagentState | undefined, probed: SubagentState): SubagentState {
	if (probed === "working") return "working";
	if (previous === "waiting") return "waiting";
	return probed;
}

/**
 * One `pane list` for every running subagent, keyed by surface.
 *
 * Returns an empty map when the probe itself failed (herdr missing or
 * erroring): that is not evidence any pane is gone, so callers keep the states
 * they had.
 */
export async function readPaneStates(surfaces: readonly string[]): Promise<Map<string, PaneState>> {
	const states = new Map<string, PaneState>();
	if (surfaces.length === 0) return states;

	const exec = await getHerdrRunner().async(paneListArgs());
	if (!exec.ok) return states;
	for (const surface of surfaces) {
		states.set(surface, parsePaneState(exec.stdout, surface));
	}
	return states;
}

// ── Last tool from the child's transcript ──

/** How much of the tail of a child session file {@link readLastTool} reads. */
export const LAST_TOOL_TAIL_BYTES = 64 * 1024;

function toolNameOf(entry: Record<string, unknown>): string | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as
		| { role?: unknown; toolName?: unknown; content?: Array<{ type?: unknown; name?: unknown }> }
		| undefined;
	if (!message) return undefined;

	// A completed call: the toolResult message names the tool it answered.
	if (message.role === "toolResult" && typeof message.toolName === "string") {
		return message.toolName;
	}
	// A call in flight: the assistant's last toolCall block.
	if (message.role === "assistant" && Array.isArray(message.content)) {
		for (let i = message.content.length - 1; i >= 0; i--) {
			const block = message.content[i];
			if (block?.type === "toolCall" && typeof block.name === "string") return block.name;
		}
	}
	return undefined;
}

/**
 * The last tool the child called, from the tail of its session file.
 *
 * herdr reports a pane's *state*, not what the agent is doing, and the parent
 * must not scrape the screen; the child's own transcript is the one structured
 * source. Reading a bounded tail keeps this cheap enough for a 3-second timer,
 * and every failure (no file yet, a half-written line, a truncated JSON line at
 * the read boundary) degrades to `undefined`.
 */
export function readLastTool(sessionFile: string, maxBytes = LAST_TOOL_TAIL_BYTES): string | undefined {
	let text: string;
	try {
		const fd = openSync(sessionFile, "r");
		try {
			const { size } = fstatSync(fd);
			const start = Math.max(0, size - maxBytes);
			const buffer = Buffer.alloc(size - start);
			readSync(fd, buffer, 0, buffer.length, start);
			text = buffer.toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}

	const lines = text.split("\n").filter((line) => line.trim() !== "");
	for (let i = lines.length - 1; i >= 0; i--) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(lines[i]);
		} catch {
			// The first line of a tail read can be a partial JSON object.
			continue;
		}
		if (typeof parsed !== "object" || parsed === null) continue;
		const tool = toolNameOf(parsed as Record<string, unknown>);
		if (tool) return tool;
	}
	return undefined;
}
