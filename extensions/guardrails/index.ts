/**
 * guardrails — non-blocking nudges against bad habits while working with an
 * agent. Born from an audit of past sessions (orchestrator sessions living at
 * 350-700k tokens of context; stranded merges from overlapping parallel
 * builders; big asks built without a spec) and from the Pocock/Zechner reading.
 *
 * Principles:
 *  - Proportional. Quick, non-destructive work in dotfiles, ~/.pi, ~/.config,
 *    /tmp, or on main/master with a tiny diff gets no ceremony.
 *  - Nudge, don't nag. Each warning fires once per condition. Only two things
 *    can block, and only where a machine can be sure: two builders in the same
 *    turn declaring the same source file, and push / PR with unverified work
 *    (the latter asks first).
 *  - `/guardrails off` for the session when it gets in the way.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { registerHandoff } from "./handoff.ts";
import {
	BUILDER_AGENTS,
	CONTEXT_BANDS,
	assessPrompt,
	classifyCommand,
	contextBand,
	extractPaths,
	findOverlap,
	isExemptCwd,
	type PromptAssessment,
} from "./assess.ts";

const SMALL_DIFF_LINES = 50;
const REVIEW_DIFF_LINES = 150;

interface Dispatch {
	name: string;
	agent: string;
	cwd: string;
	paths: string[];
}

export default function guardrails(pi: ExtensionAPI) {
	let enabled = true;
	let warnedBand = -1;
	let grilled = false;
	let reviewed = false;
	let editedSinceTests = false;
	let pending: PromptAssessment | undefined;
	let turnDispatches: Dispatch[] = [];
	let contextPromptsOff = false;

	registerHandoff(pi);

	const slug = (text: string) =>
		text
			.toLowerCase()
			.replace(/[^a-z0-9\s-]/g, " ")
			.split(/\s+/)
			.filter((w) => w.length > 2 && !/^(the|and|for|with|that|this|from|into|please|can|you)$/.test(w))
			.slice(0, 4)
			.join("-") || "change";

	const reset = () => {
		warnedBand = -1;
		grilled = false;
		reviewed = false;
		editedSinceTests = false;
		pending = undefined;
		turnDispatches = [];
		contextPromptsOff = false;
	};

	const hasSpec = (cwd: string, text: string): boolean => {
		if (/#\d+|github\.com\/\S+\/(issues|pull)\/\d+|\b(spec|prd|ticket|plan)\b/i.test(text)) return true;
		for (const dir of ["docs/plans", "docs/specs", "specs", ".scratch"]) {
			const p = join(cwd, dir);
			if (existsSync(p)) {
				try {
					if (readdirSync(p).length > 0) return true;
				} catch {
					/* unreadable: treat as absent */
				}
			}
		}
		return false;
	};

	const git = async (ctx: ExtensionContext, args: string[]) => {
		try {
			const r = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 5000 });
			return r.code === 0 ? r.stdout.trim() : undefined;
		} catch {
			return undefined;
		}
	};

	const changedLines = async (ctx: ExtensionContext, range: string[]): Promise<number | undefined> => {
		const out = await git(ctx, ["diff", "--shortstat", ...range]);
		if (out === undefined) return undefined;
		const n = (re: RegExp) => Number(out.match(re)?.[1] ?? 0);
		return n(/(\d+) insertion/) + n(/(\d+) deletion/);
	};

	pi.on("session_start", (event, ctx) => {
		reset();
		// A resumed session may already have been grilled.
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const c of entry.message.content as any[]) {
				if (c.type === "toolCall" && c.name === "ask_user_question") grilled = true;
			}
		}
		void event;
	});

	pi.on("session_compact", () => {
		warnedBand = -1;
	});

	pi.on("input", (event) => {
		if (!enabled || event.source === "extension") return { action: "continue" };
		pending = assessPrompt(event.text);
		return { action: "continue" };
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const a = pending;
		pending = undefined;
		if (!enabled || !a || event.messageType !== "user" || !a.buildIntent) return;
		if (isExemptCwd(ctx.cwd)) return;

		const prompt = event.prompt ?? "";
		const advice: string[] = [];
		const steer: string[] = [];

		// 1. Big ask with no spec: offer to grill first. Interactive, one choice.
		if (a.size === "large" && !grilled && !hasSpec(ctx.cwd, prompt)) {
			const why = `This looks large (${a.reasons.join(", ")}) and has no spec or ticket.`;
			if (ctx.hasUI) {
				const choice = await ctx.ui.select(`guardrails: ${why}`, [
					"Grill and slice it first (Recommended)",
					"Proceed as asked",
					"Turn guardrails off for this session",
				]);
				if (choice?.startsWith("Grill")) {
					steer.push(
						"The user chose to grill and slice first. Do not write code yet: interview them with the grilling skill about this request, then propose vertical slices (one thing per session).",
					);
				} else if (choice?.startsWith("Turn")) {
					enabled = false;
					ctx.ui.setStatus("guardrails", undefined);
					return;
				}
			} else {
				advice.push(`${why} Grill and slice it first.`);
			}
		}

		if (a.size !== "trivial") {
			// 2. On main/master: offer to branch automatically.
			const branch = await git(ctx, ["branch", "--show-current"]);
			if (branch === "main" || branch === "master") {
				const name = `feat/${slug(prompt)}`;
				if (ctx.hasUI) {
					const choice = await ctx.ui.select(`guardrails: you are on ${branch}; this change is big enough for a branch.`, [
						`Create ${name} and continue (Recommended)`,
						`Stay on ${branch}`,
					]);
					if (choice?.startsWith("Create")) {
						const r = await pi.exec("git", ["switch", "-c", name], { cwd: ctx.cwd, timeout: 5000 });
						if (r.code === 0) ctx.ui.notify(`guardrails: switched to ${name}`, "info");
						else ctx.ui.notify(`guardrails: could not create ${name}: ${r.stderr.trim().split("\n")[0]}`, "warning");
					}
				} else {
					advice.push(`You are on ${branch}; use a branch or worktree.`);
				}
			}

			// 3. Uncommitted files already present: offer a reversible stash.
			const dirty = await git(ctx, ["status", "--porcelain"]);
			if (dirty) {
				const n = dirty.split("\n").length;
				if (ctx.hasUI) {
					const choice = await ctx.ui.select(`guardrails: ${n} uncommitted file(s) are already in the tree.`, [
						"Stash them (git stash -u, easy to pop) (Recommended)",
						"Continue with them in the tree",
					]);
					if (choice?.startsWith("Stash")) {
						const r = await pi.exec("git", ["stash", "push", "-u", "-m", `guardrails: before ${slug(prompt)}`], {
							cwd: ctx.cwd,
							timeout: 10000,
						});
						ctx.ui.notify(
							r.code === 0 ? "guardrails: stashed. Restore later with `git stash pop`." : "guardrails: stash failed, leaving the tree as is.",
							r.code === 0 ? "info" : "warning",
						);
					}
				} else {
					advice.push(`${n} uncommitted file(s) in the tree; commit or stash first.`);
				}
			}
		}

		const lines = [...advice, ...steer];
		if (lines.length === 0) return;
		return {
			message: {
				customType: "guardrails",
				content: `Guardrail notice from the user's own setup: ${lines.join(" ")}`,
				display: true,
			},
		};
	});

	pi.on("agent_settled", async (event, ctx) => {
		if (!enabled || event.aborted) return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null) return;
		const k = Math.round(tokens / 1000);
		ctx.ui.setStatus("guardrails", tokens >= CONTEXT_BANDS[0] ? `ctx ${k}k` : undefined);
		const band = contextBand(tokens);
		if (band <= warnedBand || contextPromptsOff) return;
		warnedBand = band;

		const why = `context is at ${k}k tokens, past the ~${CONTEXT_BANDS[0] / 1000}k zone where quality holds.`;
		if (!ctx.hasUI || ctx.mode !== "tui") {
			ctx.ui.notify(`guardrails: ${why} Consider a handoff and a fresh session.`, "warning");
			return;
		}
		const choice = await ctx.ui.select(`guardrails: ${why}`, [
			"Hand off to a fresh session now (writes the note, runs /new, continues) (Recommended)",
			"Not now (ask again at the next threshold)",
			"Don't ask again this session",
		]);
		if (choice?.startsWith("Hand off")) {
			pi.sendUserMessage("/handoff-now", { expandPromptTemplates: true });
		} else if (choice?.startsWith("Don't")) {
			contextPromptsOff = true;
		}
	});

	pi.on("turn_start", () => {
		turnDispatches = [];
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;

		if (event.toolName === "edit" || event.toolName === "write") {
			editedSinceTests = true;
			reviewed = false;
			return;
		}

		if (event.toolName === "ask_user_question") {
			grilled = true;
			return;
		}

		if (event.toolName === "read") {
			const p = String((event.input as any)?.path ?? "");
			if (/grill(ing|-me)?\/SKILL\.md$/.test(p)) grilled = true;
			if (/code-review\/SKILL\.md$/.test(p)) reviewed = true;
			return;
		}

		if (event.toolName === "subagent") {
			const input = event.input as any;
			const agent = String(input?.agent ?? "");
			if (agent === "reviewer") reviewed = true;
			if (!BUILDER_AGENTS.has(agent)) return;
			const d: Dispatch = {
				name: String(input?.name ?? agent),
				agent,
				cwd: String(input?.cwd ?? ctx.cwd),
				paths: extractPaths(String(input?.task ?? "")),
			};
			for (const prev of turnDispatches) {
				if (prev.cwd !== d.cwd) continue;
				const shared = findOverlap(prev.paths, d.paths);
				if (shared.length > 0) {
					return {
						block: true,
						reason: `guardrails: ${d.name} and ${prev.name} both list ${shared.slice(0, 3).join(", ")} in the same checkout. Dispatch ${d.name} after ${prev.name} reports, so it builds on the merged result.`,
					};
				}
			}
			turnDispatches.push(d);
			return;
		}

		if (event.toolName !== "bash" || isExemptCwd(ctx.cwd)) return;
		const kind = classifyCommand(String((event.input as any)?.command ?? ""));
		if (kind !== "commit" && kind !== "push" && kind !== "pr") return;

		const lines =
			kind === "commit"
				? await changedLines(ctx, ["HEAD"])
				: ((await changedLines(ctx, ["@{u}..HEAD"])) ?? (await changedLines(ctx, ["origin/HEAD...HEAD"])));
		if (lines !== undefined && lines < SMALL_DIFF_LINES) return; // quick change: no ceremony

		const problems: string[] = [];
		if (editedSinceTests) problems.push("no passing test/typecheck run since the last edit");
		if (!reviewed && (lines ?? REVIEW_DIFF_LINES) >= REVIEW_DIFF_LINES) {
			problems.push(`no fresh-context review of a ${lines ?? "large"}-line diff`);
		}
		if (problems.length === 0) return;

		const msg = `guardrails: ${kind === "commit" ? "committing" : kind === "push" ? "pushing" : "opening a PR"} with ${problems.join(" and ")}.`;
		if (kind === "commit" || !ctx.hasUI) {
			ctx.ui.notify(msg, "warning");
			return;
		}
		const choice = await ctx.ui.select(`${msg} Continue?`, ["Continue anyway", "Cancel"]);
		if (choice !== "Continue anyway") return { block: true, reason: `${msg} The user cancelled; run the checks or the review first.` };
	});

	pi.on("tool_result", (event) => {
		if (!enabled || event.toolName !== "bash" || event.isError) return;
		if (classifyCommand(String((event.input as any)?.command ?? "")) === "test") editedSinceTests = false;
	});

	pi.registerCommand("guardrails", {
		description: "guardrails on | off | status",
		getArgumentCompletions: (prefix) => {
			const items = ["on", "off", "status"].filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "on") enabled = true;
			else if (a === "off") enabled = false;
			ctx.ui.notify(
				`guardrails ${enabled ? "on" : "off"} | grilled=${grilled} reviewed=${reviewed} unverified-edits=${editedSinceTests}`,
				"info",
			);
			if (!enabled) ctx.ui.setStatus("guardrails", undefined);
		},
	});
}
