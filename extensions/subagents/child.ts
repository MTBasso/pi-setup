/**
 * Child-side extension: loaded into every subagent pane.
 *
 * The parent (`./index.ts`) launches each child with `--no-extensions`, so none
 * of the user's global extensions are present — including herdr's own
 * `~/.pi/agent/extensions/herdr-agent-state.ts` integration. This file is
 * handed to the child explicitly with `-e` and supplies the three things a
 * child needs on its own:
 *
 * 1. `ask_question` — the child's way to reach its parent mid-run. It writes
 *    `${PI_SUBAGENT_SESSION}.ask`, parks the session (auto-exit is suppressed
 *    for that turn) and returns. The parent's watcher picks the file up,
 *    deletes it and steers the question into its own session; the parent
 *    answers with `subagent_message`, which lands as the child's next turn.
 * 2. The card (`card.ts`) — three rows saying which agent this pane is, what it
 *    was asked and what it is doing right now, in plain language
 *    (Ctrl+Alt+O adds the tool list). In a pane of {@link COMPACT_ROWS} rows or
 *    fewer, a non-capturing overlay shows the card alone.
 * 3. The `agent_end` auto-exit rules — an ambient worker shuts its own session
 *    down when its loop ends, so its result reaches the parent. A pending
 *    question, or children of its own still in flight, keeps it open instead.
 *
 * New in this port: the child reports its own lifecycle to herdr
 * (`pane report-agent <pane> --source pi-setup --agent <name> --state
 * working|blocked|idle`) on `agent_start`, `ask_question` and `agent_settled`.
 * herdr's agent-state integration is a user-level extension, so it is disabled
 * inside a `--no-extensions` child; without this report the parent's status
 * widget and `pane list` would see no state at all. Every report is
 * best-effort: no herdr (`HERDR_ENV` unset) means no call, and a failed call is
 * never surfaced to the child.
 *
 * Dropped from the donor (`pi-interactive-subagents/subagents/subagent-done.ts`):
 * the `activity.ts` recorder and every event hook that only fed it, and
 * `PI_DENY_TOOLS` — a child is granted a `--tools` allowlist rather than denied
 * tools, so it cannot know what it lacks.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CARD_ROWS, COMPACT_ROWS, type CardState, cardLines, describeTool, type Paint, taskTitleOf } from "./card.ts";
import { getHerdrRunner } from "./herdr.ts";

/** Widget key for the card shown above the child's editor. */
export const WIDGET_KEY = "subagent-identity";

/**
 * `input` fires for every submitted message, including the very first task
 * message that starts an autonomous child. Only input *after* the first agent
 * run has started counts as a human/orchestrator takeover.
 */
export function shouldMarkUserTookOver(agentStarted: boolean): boolean {
	return agentStarted;
}

/**
 * Number of child subagents this session itself still has in flight.
 *
 * When this extension is loaded inside a child that may spawn its own children,
 * `index.ts` runs in the same process and publishes a live count through a
 * shared process-global symbol. Without it, a child that spawns helpers and
 * then ends its turn would auto-exit immediately — killing the session before
 * its children report back. Returns 0 when the spawning tools are not loaded,
 * so such children auto-exit exactly as before.
 */
export function runningChildrenCount(): number {
	const fn = (globalThis as any)[Symbol.for("pi-subagents/running-children-count")];
	if (typeof fn !== "function") return 0;
	try {
		const n = fn();
		return typeof n === "number" && n > 0 ? n : 0;
	} catch {
		return 0;
	}
}

/**
 * Whether an auto-exit child should shut down now that its agent loop ended.
 *
 * Manual input must not strand an auto-exit child: if the latest turn completed
 * normally, close the session. Escape/abort leaves it open for inspection or
 * another prompt. `stopReason: "error"` (exhausted retries, provider overload)
 * also returns true — the child has to shut down so the parent wakes up — and
 * is paired with {@link findLatestAssistantError} so the parent learns it
 * failed rather than completed.
 */
export function shouldAutoExitOnAgentEnd(
	_userTookOver: boolean,
	messages: any[] | undefined,
): boolean {
	if (messages) {
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg?.role === "assistant") {
				return msg.stopReason !== "aborted";
			}
		}
	}
	return true;
}

export interface SubagentErrorInfo {
	errorMessage: string;
	stopReason: "error";
}

/**
 * If the last assistant message of the turn ended with `stopReason: "error"`,
 * return its error info so the parent can surface a clear failure instead of
 * silently treating the run as completed. `null` when the turn completed
 * normally or was aborted (aborts are handled by
 * {@link shouldAutoExitOnAgentEnd}).
 */
export function findLatestAssistantError(messages: any[] | undefined): SubagentErrorInfo | null {
	if (!messages) return null;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "assistant") continue;
		if (msg.stopReason !== "error") return null;
		const raw = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
		return {
			errorMessage: raw || "Subagent agent loop ended with stopReason=error (no errorMessage field).",
			stopReason: "error",
		};
	}
	return null;
}

// ── herdr lifecycle reporting ──

/** Agent states the parent's widget understands. */
export type ChildState = "working" | "blocked" | "idle";

/** `--source` tag, so herdr can tell pi-setup's reports from anyone else's. */
export const REPORT_SOURCE = "pi-setup";

/**
 * The pane this child reports to: the pane id the parent recorded for it
 * (`PI_SUBAGENT_SURFACE`), else the pane herdr itself put us in. `undefined`
 * when we are not inside herdr at all — which means no report is sent.
 */
export function reportPaneId(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.HERDR_ENV !== "1") return undefined;
	const surface = (env.PI_SUBAGENT_SURFACE ?? "").trim();
	if (surface) return surface;
	const pane = (env.HERDR_PANE_ID ?? "").trim();
	return pane || undefined;
}

/** Exact argv for one state report. */
export function reportAgentArgs(pane: string, agent: string, state: ChildState): string[] {
	return ["pane", "report-agent", pane, "--source", REPORT_SOURCE, "--agent", agent, "--state", state];
}

/**
 * Report this child's state to herdr. Returns true only when a call was made
 * and herdr accepted it. Never throws: a missing or failing herdr must not take
 * a child down mid-task.
 */
export function reportChildState(state: ChildState, env: NodeJS.ProcessEnv = process.env): boolean {
	const pane = reportPaneId(env);
	if (!pane) return false;
	const agent = (env.PI_SUBAGENT_NAME ?? "").trim() || (env.PI_SUBAGENT_AGENT ?? "").trim() || "subagent";
	try {
		return getHerdrRunner().sync(reportAgentArgs(pane, agent, state)).ok;
	} catch {
		return false;
	}
}

// ── numbered Anthropic account support ──

/**
 * `--model anthropic-account-2/<id>[:thinking]` -> `{ provider, modelId }`.
 * Only an explicit CLI selection counts, never saved defaults.
 */
export function selectedAnthropicAccount(argv: readonly string[]): { provider: string; modelId: string } | undefined {
	let selected: string | undefined;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--") break;
		if (argv[i] === "--model" && argv[i + 1]) selected = argv[++i];
		else if (argv[i].startsWith("--model=")) selected = argv[i].slice("--model=".length);
	}
	const m = selected?.match(/^(anthropic-account-[1-9]\d*)\/([^:]+)/);
	return m ? { provider: m[1], modelId: m[2] } : undefined;
}

/**
 * A child runs with `--no-extensions`, so pi-multi-account's numbered provider
 * (`anthropic-account-N`) does not exist there and its auth.json login is
 * unusable ("No API key found"). Register a minimal stand-in that serves the
 * parent-maintained access token. `refreshToken` is deliberately a no-op: a
 * child must never spend the refresh token (rotation would log the parent out).
 */
function registerAnthropicAccount(pi: ExtensionAPI): void {
	const sel = selectedAnthropicAccount(process.argv);
	if (!sel) return;
	let access: string | undefined;
	try {
		const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
		access = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))[sel.provider]?.access;
	} catch {
		return;
	}
	if (!access) return;
	pi.registerProvider(sel.provider, {
		baseUrl: "https://api.anthropic.com",
		api: "anthropic-messages",
		oauth: {
			name: sel.provider,
			async login() {
				throw new Error("Log in from the parent session");
			},
			async refreshToken(credentials: any) {
				return credentials;
			},
			getApiKey: (credentials: any) => credentials.access,
		},
		models: [
			{
				id: sel.modelId,
				name: sel.modelId,
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 64000,
			},
		],
	} as any);
}

export default function (pi: ExtensionAPI) {
	registerAnthropicAccount(pi);
	// Identity comes from the env the parent set on the launch line.
	const subagentName = process.env.PI_SUBAGENT_NAME ?? "";
	const subagentAgent = process.env.PI_SUBAGENT_AGENT ?? "";
	const autoExit = process.env.PI_SUBAGENT_AUTO_EXIT === "1";

	let toolNames: string[] = [];
	let expanded = false;

	// What the card shows. `activity` is the plain-language current step.
	const startedAt = Date.now();
	let taskTitle = (process.env.PI_SUBAGENT_TASK ?? "").trim();
	let activity = "Starting up…";
	let cardState: CardState = "working";
	/** The card's tui handle, for the once-a-second elapsed-time repaint. */
	let cardTui: { requestRender(): void } | undefined;
	let cardTimer: ReturnType<typeof setInterval> | undefined;

	function setActivity(text: string): void {
		if (text === activity) return;
		activity = text;
		cardTui?.requestRender();
	}

	function setCardState(next: CardState): void {
		if (next === cardState) return;
		cardState = next;
		cardTui?.requestRender();
	}

	let userTookOver = false;
	let agentStarted = false;
	// Set when ask_question is called; suppresses auto-exit so the session stays
	// open while it waits for the parent's reply. Cleared when the reply lands —
	// on `input` (a reply steered into the current run) and on `agent_start` (a
	// reply that starts a fresh turn after parking).
	let awaitingAnswer = false;

	function startCardTimer(tui: { requestRender(): void }): void {
		cardTui = tui;
		if (cardTimer) return;
		cardTimer = setInterval(() => cardTui?.requestRender(), 1000);
		cardTimer.unref?.();
	}

	/** Card rows at `width` columns, painted from the pi theme. */
	function currentCardLines(theme: any, width: number): string[] {
		const paint: Paint = {
			accent: (t) => theme.fg("accent", t),
			dim: (t) => theme.fg("dim", t),
			bold: (t) => theme.bold(t),
			state: (s, t) => theme.fg(s === "working" ? "accent" : s === "waiting" ? "warning" : "success", t),
		};
		return cardLines(
			{
				label: subagentAgent || subagentName,
				title: taskTitle,
				activity,
				state: cardState,
				elapsedMs: Date.now() - startedAt,
			},
			width,
			paint,
		);
	}

	/** Pad one painted row to `inner` columns and put the card background behind it. */
	function cardRow(theme: any, row: string, inner: number): string {
		const pad = " ".repeat(Math.max(0, inner - visibleWidth(row)));
		return theme.bg("toolSuccessBg", ` ${row}${pad} `);
	}

	function renderWidget(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui, theme) => {
				startCardTimer(tui);
				return {
					invalidate() {},
					render(width: number): string[] {
						const inner = Math.max(1, width - 2);
						const rows = currentCardLines(theme, inner);
						if (expanded) {
							const list = toolNames.map((name) => theme.fg("dim", name)).join(theme.fg("muted", ", "));
							rows.push(theme.fg("muted", `${toolNames.length} tools: `) + list);
						}
						return rows.map((row) => cardRow(theme, row, inner));
					},
				};
			},
			{ placement: "aboveEditor" },
		);
	}

	/**
	 * In a pane too short for pi's own interface (the parent squeezes subagent
	 * panes down so many fit at once), the card is all that is shown: a
	 * non-capturing overlay that covers the whole pane, visible only while the
	 * pane is at most {@link COMPACT_ROWS} tall. It takes no input, so a follow-up
	 * typed into the pane still reaches the editor underneath.
	 */
	function renderCompactOverlay(ctx: ExtensionContext): void {
		if (!ctx.hasUI || typeof (ctx.ui as any).custom !== "function") return;
		void (ctx.ui as any)
			.custom(
				(tui: any, theme: any) => {
					startCardTimer(tui);
					return {
						invalidate() {},
						render(width: number): string[] {
							const inner = Math.max(1, width - 2);
							const height = Math.max(1, tui.terminal?.rows ?? CARD_ROWS);
							const rows = currentCardLines(theme, inner).slice(0, height);
							while (rows.length < height) rows.push("");
							return rows.map((row) => cardRow(theme, row, inner));
						},
					};
				},
				{
					overlay: true,
					overlayOptions: {
						anchor: "top-left",
						width: "100%",
						maxHeight: "100%",
						margin: 0,
						nonCapturing: true,
						visible: (_w: number, h: number) => h <= COMPACT_ROWS,
					},
				},
			)
			.catch(() => {});
	}

	// Identity widget on session start.
	pi.on("session_start", (_event, ctx) => {
		toolNames = pi
			.getAllTools()
			.map((tool) => tool.name)
			.sort();
		renderWidget(ctx);
		renderCompactOverlay(ctx);
	});

	// Fallback for a parent that did not pass PI_SUBAGENT_TASK (an older or
	// not-yet-reloaded one): derive the title from the first prompt, which is the
	// task itself or an `@file` reference to it.
	pi.on("before_agent_start", (event, ctx) => {
		if (taskTitle || (event as { messageType?: string }).messageType !== "user") return;
		let text = (event as { prompt?: string }).prompt ?? "";
		const ref = text.match(/(?:^|\s)@(\/\S+)/)?.[1];
		if (ref) {
			try {
				text = `${readFileSync(ref, "utf8")}\n${text}`;
			} catch {
				/* unreadable: use the prompt as is */
			}
		}
		taskTitle = taskTitleOf(text, ctx.cwd);
		cardTui?.requestRender();
	});

	pi.on("input", () => {
		// A submitted message is the parent's (or a human's) reply — the pending
		// ask_question has been answered, however it was delivered. Cleared here
		// and not only on agent_start because a reply steered in *mid-run* is
		// absorbed into the current run: no new agent_start fires, so without
		// this the flag would stay set and agent_end would park the session as
		// waiting even though the answer already arrived.
		awaitingAnswer = false;
		if (agentStarted) setCardState("working");
		if (!shouldMarkUserTookOver(agentStarted)) return;
		userTookOver = true;
	});

	pi.on("agent_start", () => {
		agentStarted = true;
		// A new turn is starting — any pending question has been answered (or
		// superseded), so auto-exit resumes normally when this turn ends.
		awaitingAnswer = false;
		setCardState("working");
		setActivity("Thinking…");
		reportChildState("working");
	});

	// The card's activity row follows the model: a tool call names its step,
	// everything between calls is thinking.
	pi.on("tool_execution_start", (event) => {
		setActivity(describeTool(event.toolName, event.args));
	});
	pi.on("tool_execution_end", () => {
		setActivity("Thinking…");
	});

	pi.on("agent_end", (event, ctx) => {
		const messages = event.messages as any[] | undefined;
		// Never shut down while work is still in flight:
		//  - awaitingAnswer: an ask_question is pending the parent's reply;
		//  - runningChildrenCount(): this child spawned helpers and is waiting
		//    for their results, which arrive as steered turns.
		const hasPendingChildren = runningChildrenCount() > 0;
		if (awaitingAnswer) {
			setCardState("waiting");
			setActivity("Waiting for the parent's answer");
		} else if (hasPendingChildren) {
			setCardState("waiting");
			setActivity("Waiting for its helpers");
		} else {
			setCardState("done");
			setActivity("Finished");
		}
		const shouldExit =
			!awaitingAnswer && !hasPendingChildren && autoExit && shouldAutoExitOnAgentEnd(userTookOver, messages);

		if (shouldExit) {
			// Surface stopReason: "error" turns (auto-retry exhausted, provider
			// overload) through the `.exit` sidecar so the parent reports a clear
			// failure instead of mistaking a crash for a clean completion.
			const errorInfo = findLatestAssistantError(messages);
			const sessionFile = process.env.PI_SUBAGENT_SESSION;
			if (errorInfo && sessionFile) {
				try {
					writeFileSync(
						`${sessionFile}.exit`,
						JSON.stringify({
							type: "error",
							errorMessage: errorInfo.errorMessage,
							stopReason: errorInfo.stopReason,
						}),
					);
				} catch {
					// Best effort — the parent can still recover the errorMessage
					// from the session file.
				}
			}

			// The process is about to go away, so this is the last chance to
			// leave the pane looking idle rather than mid-run.
			reportChildState("idle");
			ctx.shutdown();
			return;
		}

		if (autoExit) {
			// Auto-exit is decided by whether the latest turn completed normally,
			// not by who initiated it.
			userTookOver = false;
		}
	});

	pi.on("agent_settled", () => {
		// The run has fully settled (no retry, compaction or queued continuation
		// pending). A parked session is blocked on its parent, not idle.
		reportChildState(awaitingAnswer || runningChildrenCount() > 0 ? "blocked" : "idle");
	});

	pi.on("session_shutdown", () => {
		if (cardTimer) clearInterval(cardTimer);
		cardTimer = undefined;
	});

	// Toggle expand/collapse of the tool list.
	pi.registerShortcut("ctrl+alt+o", {
		description: "Toggle subagent identity widget",
		handler: (ctx) => {
			expanded = !expanded;
			renderWidget(ctx);
		},
	});

	pi.registerTool({
		name: "ask_question",
		label: "Ask a question",
		description:
			"Ask the parent agent that spawned you one question and pause until it replies. " +
			"Use this when requirements are ambiguous, a decision would materially affect your work, you're blocked, " +
			"or you need information or confirmation only the parent has. Prefer asking over guessing. " +
			"Your session stays open while you wait — the answer arrives as your next message, then you continue. " +
			"Ask exactly one question per call; make separate calls for unrelated questions.",
		promptSnippet:
			"Use this tool to ask the parent agent one clarifying, missing-requirement, preference, or decision question before continuing — instead of guessing.",
		promptGuidelines: [
			"Ask exactly one question per tool call.",
			"If you need answers to multiple things, make separate ask_question calls instead of bundling them.",
			"Prefer this tool over guessing when requirements, preferences, or implementation choices are unclear.",
			"Use it when multiple valid paths exist and the right one depends on the parent's intent.",
			"Give enough context in the question that the parent can answer without re-reading your whole task.",
			"After asking, stop and wait — the reply will arrive as your next message.",
		],
		parameters: Type.Object({
			question: Type.String({
				description:
					"The single freeform question to ask the parent agent. Include enough context to answer it directly.",
			}),
		}),
		async execute(_toolCallId, params) {
			const sessionFile = process.env.PI_SUBAGENT_SESSION;
			if (!sessionFile) {
				throw new Error(
					"ask_question is only available in subagent contexts. " +
						"PI_SUBAGENT_SESSION environment variable is not set.",
				);
			}

			// Park the session: suppress auto-exit for this turn. The parent's
			// watcher picks up the `.ask` signal and notifies its session, which
			// answers with subagent_message.
			awaitingAnswer = true;
			reportChildState("blocked");

			const askData = {
				name: subagentName || "subagent",
				agent: subagentAgent,
				question: params.question,
			};
			writeFileSync(`${sessionFile}.ask`, JSON.stringify(askData));

			return {
				content: [
					{
						type: "text",
						text:
							"Question sent to the parent agent. Stop here and wait — do not continue working or " +
							"assume an answer. Their reply will arrive as your next message.",
					},
				],
				details: { question: params.question },
			};
		},
		renderCall(args, theme) {
			const text =
				theme.fg("toolTitle", theme.bold("ask_question ")) +
				theme.fg("muted", String((args as any).question ?? ""));
			return new Text(text, 0, 0);
		},
	});
}
