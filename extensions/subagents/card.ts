/**
 * The subagent card: three rows that say, in plain language, which subagent
 * this pane is and what it is doing right now.
 *
 *   [reviewer] · ● working · 1:42
 *   Review the auth middleware for token handling
 *   Reading src/auth/session.ts
 *
 * Pure on purpose — no pi runtime, no clock — so `child.ts` renders it and the
 * tests assert it without a terminal. Colour is injected through {@link Paint}.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

/** What the child is doing, as far as the card is concerned. */
export type CardState = "working" | "waiting" | "done";

export interface CardInput {
	/** Agent or cosmetic name, shown as `[name]`. */
	label: string;
	/** One line of what the subagent was asked to do. */
	title: string;
	/** Human-language description of the current step. */
	activity: string;
	state: CardState;
	elapsedMs: number;
}

/** Colour hooks. Each returns the text, possibly wrapped in ANSI. */
export interface Paint {
	accent(text: string): string;
	dim(text: string): string;
	state(state: CardState, text: string): string;
	bold(text: string): string;
}

/** No styling at all. */
export const PLAIN: Paint = {
	accent: (t) => t,
	dim: (t) => t,
	state: (_s, t) => t,
	bold: (t) => t,
};

/** Rows the card takes. A pane shorter than this cannot show it whole. */
export const CARD_ROWS = 3;

/**
 * A pane this many rows tall or shorter shows only the card (a covering overlay
 * in `child.ts`); the parent's layout also treats such a pane as "squeezed".
 */
export const COMPACT_ROWS = 8;

const STATE_TEXT: Record<CardState, string> = {
	working: "● working",
	waiting: "◌ waiting for the parent",
	done: "✓ done",
};

/** `0:07`, `12:30`, `1:02:03`. */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const s = total % 60;
	const m = Math.floor(total / 60) % 60;
	const h = Math.floor(total / 3600);
	const two = (n: number) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** First non-empty line, whitespace collapsed. Empty string when there is none. */
export function firstLine(text: string): string {
	for (const line of text.split("\n")) {
		const t = line.replace(/\s+/g, " ").trim();
		if (t) return t;
	}
	return "";
}

/** Longest title the card keeps; the pane width trims further. */
const TITLE_MAX = 60;

/** Cut at a word boundary when one is close to the limit. */
function simplify(text: string, max = TITLE_MAX): string {
	const t = text.replace(/\s+/g, " ").trim();
	if (t.length <= max) return t;
	const cut = t.slice(0, max - 1);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** A ticket file's title: its first `# ` heading, else its file name as words. */
function ticketTitle(ticketPath: string, cwd: string | undefined): string {
	const abs = isAbsolute(ticketPath) ? ticketPath : resolve(cwd ?? process.cwd(), ticketPath);
	try {
		const heading = readFileSync(abs, "utf8").match(/^#\s+(.+)$/m)?.[1];
		if (heading) return heading.replace(/^(?:ticket\s*)?\d+\s*[:.\-–—]\s*/i, "");
	} catch {
		/* unreadable: fall back to the file name */
	}
	return basename(abs)
		.replace(/\.[a-z]+$/i, "")
		.replace(/^\d+[-_ ]*/, "")
		.replace(/[-_]+/g, " ")
		.trim();
}

/**
 * The card's title for a task prompt, short and human: the ticket's title when
 * the task names a ticket file, else the handoff heading, else the first
 * meaningful line. `cwd` resolves a relative ticket path.
 */
export function taskTitleOf(task: string, cwd?: string): string {
	const raw = task.replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?file\b[^>]*>/gi, ""); // `@file` prompts arrive wrapped in <file name="…">
	let text = raw
		.split("\n")
		.filter((l) => !/^\s*(Complete your task autonomously|Your FINAL assistant message|You are (explicitly )?authori[sz]ed)\b/i.test(l))
		.join("\n");
	const ticket = text.match(/^[\s>*-]*Ticket:\s*`?([^\s`]+\.md)`?/im)?.[1];
	if (ticket) {
		const t = ticketTitle(ticket, cwd);
		if (t) return simplify(t);
	}
	const handoff = text.match(/^#+\s*Handoff:\s*(.+)$/im)?.[1];
	if (handoff && !/^<.*>$/.test(handoff.trim())) return simplify(handoff);
	// "Read /tmp/brief.txt …" / "Your full brief is in /tmp/brief.txt": the brief is the real task.
	const brief = raw.match(/(?:\bRead|\bbrief is in|\bsee)\s+`?((?:\/|~\/)[^\s`]+\.(?:txt|md))`?/i)?.[1];
	if (brief) {
		try {
			text = readFileSync(brief.startsWith("~/") ? join(homedir(), brief.slice(2)) : brief, "utf8");
		} catch {
			/* unreadable: describe the pointer itself */
		}
	}
	text = text.trim();
	// `TASK: ticket #341 "Palettes as data; …"` → the quoted ticket title.
	const quoted = text.match(/^(?:task:\s*)?(?:ticket|issue|finding)\s*#?\d+\s*[:\-–—]?\s*["“]([^"”]+)["”]/i)?.[1];
	if (quoted) return simplify(quoted.split(/[;:]/)[0] ?? quoted);
	const line = firstLine(text)
		.replace(/^[#>*\-\s]+/, "")
		.replace(/^task:\s*/i, "");
	// First sentence, without the "You are ..." role preamble.
	const sentence = (line.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ?? line).replace(/^you are (?:now |going to )?(?:an? |the )?/i, "");
	return simplify(sentence.charAt(0).toUpperCase() + sentence.slice(1));
}

function clip(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function str(args: unknown, key: string): string {
	const v = (args as Record<string, unknown> | null | undefined)?.[key];
	return typeof v === "string" ? v : "";
}

/** A path as a person would say it: the last two segments. */
function shortPath(p: string): string {
	if (!p) return "";
	const parts = p.split("/").filter(Boolean);
	if (parts.length <= 2) return parts.join("/") || basename(p);
	return parts.slice(-2).join("/");
}

/**
 * One sentence for a tool call. Deterministic: derived from the tool name and
 * its arguments, never from a model call.
 */
export function describeTool(toolName: string, args: unknown): string {
	switch (toolName) {
		case "read": {
			const p = shortPath(str(args, "path"));
			return p ? `Reading ${p}` : "Reading a file";
		}
		case "write": {
			const p = shortPath(str(args, "path"));
			return p ? `Writing ${p}` : "Writing a file";
		}
		case "edit": {
			const p = shortPath(str(args, "path"));
			return p ? `Editing ${p}` : "Editing a file";
		}
		case "bash": {
			const cmd = clip(firstLine(str(args, "command")), 80);
			return cmd ? `Running ${cmd}` : "Running a command";
		}
		case "ask_question":
			return "Asking the parent a question";
		case "subagent":
			return `Starting a helper${str(args, "name") ? `: ${str(args, "name")}` : ""}`;
		case "codemode":
			return "Running a script";
		case "web_search":
		case "search_web":
			return "Searching the web";
		case "fetch_content":
		case "web_fetch":
			return "Reading a web page";
		default: {
			const words = toolName.replace(/[_-]+/g, " ").trim();
			return words ? `Using ${words}` : "Working";
		}
	}
}

/** Shorten `text` to at most `width` columns with an ellipsis. */
function fit(text: string, width: number): string {
	if (width <= 0) return "";
	return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

/**
 * The three card rows, each at most `width` columns of visible text. Colour is
 * applied after fitting, so ANSI never counts against the width.
 */
export function cardLines(card: CardInput, width: number, paint: Paint = PLAIN): string[] {
	const tag = `[${card.label || "subagent"}]`;
	const state = STATE_TEXT[card.state];
	const elapsed = formatElapsed(card.elapsedMs);
	const sep = " · ";

	// Row 1 degrades from the right: drop elapsed, then the state, before the tag.
	let row1: string;
	const full = `${tag}${sep}${state}${sep}${elapsed}`;
	if (full.length <= width) {
		row1 = paint.bold(paint.accent(tag)) + paint.dim(sep) + paint.state(card.state, state) + paint.dim(sep) + paint.dim(elapsed);
	} else if (`${tag}${sep}${state}`.length <= width) {
		row1 = paint.bold(paint.accent(tag)) + paint.dim(sep) + paint.state(card.state, state);
	} else {
		row1 = paint.bold(paint.accent(fit(tag, width)));
	}

	const row2 = paint.bold(fit(card.title || "Working on its task", width));
	const row3 = paint.dim(fit(card.activity || "Starting up…", width));
	return [row1, row2, row3];
}
