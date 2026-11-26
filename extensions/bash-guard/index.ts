/**
 * bash-guard — the one guardrail that survives from foreman-pi.
 *
 * Behaviour branches once, at registration time, on the process environment
 * (`FOREMAN_PI_SUBAGENT`, then `PI_SUBAGENT_DEPTH`, which
 * `extensions/subagents` sets to `<parent + 1>` in every child it spawns):
 *
 * - **Main session** (depth 0 or unset): every `bash` call is analyzed with a
 *   shell-aware heuristic; anything questionable opens a Run/Abort dialog. If
 *   the user aborts, the call is blocked and the exact command is remembered for
 *   `ABORT_REMEMBER_MS` so a retry is refused without asking again.
 *   `/bash-guard` switches between three modes (see `BashGuardMode`):
 *   `guard` (the default, prompts), `auto` (no prompts; the reduced hard-block
 *   floor stays in place), and `yolo` (100% pass-through — nothing is blocked,
 *   not even `rm -rf` or `sudo`). Bare `/bash-guard` toggles guard ↔ the last
 *   non-guard mode for the session; `/bash-guard <mode> persist` additionally
 *   writes the mode to `BASH_GUARD_MODE_FILE` (default
 *   `~/.pi/agent/bash-guard.json`) so it survives restarts and `/reload`.
 *   `--bash-guard-disabled` starts a session in `auto`, overriding the
 *   persisted mode for that startup only.
 * - **Subagent** (depth >= 1): children run headless with `--no-extensions`, so
 *   no UI exists and prompting is impossible. Instead `HEADLESS_BLOCKED` is a
 *   hard-block floor of catastrophic, non-recoverable operations.
 *
 * - **foreman-pi worker** (`FOREMAN_PI_SUBAGENT=1`): bash-guard registers
 *   nothing at all. foreman-pi spawns its headless workers with extensions
 *   on precisely so its own role-aware worker-guard can enforce policy; a
 *   second guard prompting on every git command would deadlock a `--mode
 *   json -p --no-session` process into auto-abort. Note this check must come
 *   before the `PI_SUBAGENT_DEPTH` branch and must NOT be folded into it:
 *   the headless floor hard-blocks `git commit`, which is the foreman-pi
 *   shipper role's core deliverable.
 *
 * `--bash-guard-auto-allow` keeps a non-interactive main session (piped input)
 * from blocking on a prompt it can never answer.
 *
 * This is a straight port of pi-config's extension: behaviour is deliberately
 * unchanged (the one exception is the flag-name fix recorded in
 * `docs/delete-list.md`), and the tuning candidates are recorded there rather
 * than applied here.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { SelectItem } from "@earendil-works/pi-tui";
import { Container, SelectList, Text } from "@earendil-works/pi-tui";
import { parse as shellParse } from "shell-quote";

type Severity = "high" | "medium";

type Risk = {
	severity: Severity;
	reasons: string[];
};

type OpToken = { op: string; [k: string]: unknown };

type Token = string | OpToken;

function isOpToken(t: Token): t is OpToken {
	return typeof t === "object" && t !== null && "op" in t;
}

function tokensToStrings(tokens: Token[]): string[] {
	return tokens.filter((t) => typeof t === "string") as string[];
}

function splitOnOps(tokens: Token[], splitOps: string[]): Token[][] {
	const out: Token[][] = [];
	let current: Token[] = [];
	for (const t of tokens) {
		if (isOpToken(t) && splitOps.includes(t.op)) {
			if (current.length) out.push(current);
			current = [];
			continue;
		}
		current.push(t);
	}
	if (current.length) out.push(current);
	return out;
}

function hasFlag(args: string[], flag: string): boolean {
	return args.includes(flag) || args.some((a) => a.startsWith(flag) && flag.length === 2 && a.startsWith("-"));
}

function anyArgStartsWith(args: string[], prefix: string): boolean {
	return args.some((a) => a.startsWith(prefix));
}

export function analyzeSegment(seg: Token[]): Risk | null {
	const reasons: string[] = [];
	let severity: Severity = "medium";

	const ops = seg.filter(isOpToken).map((o) => o.op);
	const args = tokensToStrings(seg);
	if (args.length === 0) return null;

	const cmd = args[0];
	const rest = args.slice(1);

	// Shell redirection / pipes are handled on the whole command, but keep some segment checks too.
	if (ops.includes("|") && (args.includes("sh") || args.includes("bash") || args.includes("zsh") || args.includes("fish"))) {
		reasons.push("pipe to a shell (possible remote code execution)");
		severity = "high";
	}

	// sudo
	if (cmd === "sudo") {
		reasons.push("sudo (elevated privileges)");
		severity = "high";
	}

	// rm/rmdir/unlink
	if (cmd === "rm" || cmd === "rmdir" || cmd === "unlink") {
		severity = "high";
		reasons.push(`${cmd} (file deletion)`);
		if (rest.some((a) => a.includes("-r") || a.includes("-R"))) reasons.push("recursive delete (-r/-R)");
		if (rest.some((a) => a.includes("-f"))) reasons.push("forced delete (-f)");
		if (ops.includes("glob")) reasons.push("glob pattern expansion (may delete many files)");
	}

	// find -delete
	if (cmd === "find" && rest.includes("-delete")) {
		severity = "high";
		reasons.push("find -delete (bulk deletion)");
	}

	// git operations (prompt on ANY git command)
	if (cmd === "git") {
		const sub = rest[0];
		const subArgs = rest.slice(1);

		// Always prompt for git commands (user requested). Keep severity medium unless an explicit high-risk pattern is detected.
		reasons.push(sub ? `git ${sub} (git command)` : "git (git command)");

		if (sub === "rm") {
			severity = "high";
			reasons.push("git rm (deletes files from working tree and stages deletions)");
		}
		if (sub === "clean" && (subArgs.some((a) => a.includes("-f")) || subArgs.includes("-d") || subArgs.includes("-x"))) {
			severity = "high";
			reasons.push("git clean (can delete untracked files)");
		}
		if (sub === "reset" && subArgs.includes("--hard")) {
			severity = "high";
			reasons.push("git reset --hard (discard changes)");
		}
		if ((sub === "checkout" || sub === "restore") && (subArgs.includes(".") || subArgs.includes("--") || subArgs.includes("--source"))) {
			severity = severity === "high" ? "high" : "medium";
			reasons.push("git checkout/restore (can overwrite working tree)");
		}
		if (sub === "push" && (subArgs.includes("--force") || subArgs.includes("--force-with-lease") || subArgs.includes("-f"))) {
			severity = "high";
			reasons.push("git push --force (rewrite remote history)");
		}
		if (sub === "reflog" && subArgs.includes("expire")) {
			severity = "high";
			reasons.push("git reflog expire (can remove recovery history)");
		}
		if (sub === "gc" && subArgs.some((a) => a.startsWith("--prune"))) {
			severity = "high";
			reasons.push("git gc --prune (can permanently delete objects)");
		}
	}

	// truncate
	if (cmd === "truncate") {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("truncate (in-place size change, can erase contents)");
	}

	// dd of=
	if (cmd === "dd" && (anyArgStartsWith(rest, "of=") || rest.includes("of"))) {
		severity = "high";
		reasons.push("dd with output file/device (can overwrite data)");
	}

	// Disk / volume management (prompt aggressively; high risk)
	// Linux: mkfs.*, wipefs, parted, fdisk, gdisk/sgdisk, lsblk, cryptsetup, LVM tools, zpool
	// macOS: diskutil, hdiutil, gpt, newfs_*, asr
	if (cmd.startsWith("mkfs")) {
		severity = "high";
		reasons.push("mkfs (filesystem formatting)");
	}
	if (cmd.startsWith("newfs_")) {
		severity = "high";
		reasons.push("newfs_* (filesystem formatting)");
	}
	if (cmd === "wipefs") {
		severity = "high";
		reasons.push("wipefs (disk signature wipe)");
	}
	if (cmd === "diskutil") {
		severity = "high";
		reasons.push("diskutil (disk management command)");
		if (rest.includes("eraseDisk") || rest.includes("eraseVolume")) {
			reasons.push("diskutil erase (destructive disk operation)");
		}
	}
	if (cmd === "hdiutil") {
		severity = "high";
		reasons.push("hdiutil (disk image management command)");
	}
	if (cmd === "gpt") {
		severity = "high";
		reasons.push("gpt (partition table manipulation)");
	}
	if (cmd === "asr") {
		severity = "high";
		reasons.push("asr (Apple Software Restore; can overwrite volumes)");
	}
	if (cmd === "parted" || cmd === "fdisk" || cmd === "gdisk" || cmd === "sgdisk") {
		severity = "high";
		reasons.push(`${cmd} (disk/partition management)`);
	}
	if (cmd === "lsblk") {
		// Usually read-only, but still disk-related; prompt as requested.
		severity = severity === "high" ? "high" : "medium";
		reasons.push("lsblk (disk listing)");
	}
	if (cmd === "cryptsetup") {
		severity = "high";
		reasons.push("cryptsetup (disk encryption management)");
	}
	if (cmd === "pvcreate" || cmd === "vgcreate" || cmd === "lvcreate") {
		severity = "high";
		reasons.push(`${cmd} (LVM volume management)`);
	}
	if (cmd === "zpool") {
		severity = "high";
		reasons.push("zpool (ZFS pool management)");
	}

	// chmod/chown recursive
	if (cmd === "chmod" && (rest.includes("-R") || rest.includes("--recursive"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("chmod -R (recursive permission changes)");
	}
	if (cmd === "chown" && (rest.includes("-R") || rest.includes("--recursive"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("chown -R (recursive ownership changes)");
	}

	// mv/cp overwriting
	if (cmd === "mv" && (rest.includes("-f") || rest.includes("--force"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("mv --force/-f (can overwrite files)");
	}
	if (cmd === "cp" && (rest.includes("-f") || rest.includes("--force"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("cp --force/-f (can overwrite files)");
	}

	// sed/perl in-place
	if (cmd === "sed" && (hasFlag(rest, "-i") || rest.includes("--in-place"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("sed -i (in-place file modification)");
	}
	if (cmd === "perl" && (rest.includes("-pi") || (rest.includes("-p") && rest.includes("-i")))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("perl -pi/-i (in-place file modification)");
	}

	// kill/shutdown/systemctl
	if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
		severity = severity === "high" ? "high" : "medium";
		reasons.push(`${cmd} (process termination)`);
		if (rest.includes("-9")) {
			severity = "high";
			reasons.push("SIGKILL (-9)");
		}
	}
	if (cmd === "shutdown" || cmd === "reboot") {
		severity = "high";
		reasons.push(`${cmd} (system power operation)`);
	}
	if (cmd === "systemctl" && (rest.includes("stop") || rest.includes("disable"))) {
		severity = severity === "high" ? "high" : "medium";
		reasons.push("systemctl stop/disable (service disruption)");
	}

	// Remote execution patterns
	if ((cmd === "curl" || cmd === "wget") && ops.includes("|")) {
		severity = "high";
		reasons.push("curl/wget piped (possible remote code execution)");
	}

	// Infra deletes
	if (cmd === "kubectl" && rest[0] === "delete") {
		severity = "high";
		reasons.push("kubectl delete (resource deletion)");
	}
	if (cmd === "terraform" && rest[0] === "destroy") {
		severity = "high";
		reasons.push("terraform destroy (infrastructure teardown)");
	}
	if (cmd === "aws" && rest[0] === "s3" && rest[1] === "rm" && rest.includes("--recursive")) {
		severity = "high";
		reasons.push("aws s3 rm --recursive (bulk deletion)");
	}
	if (cmd === "gcloud" && rest.includes("delete")) {
		severity = "high";
		reasons.push("gcloud delete (resource deletion)");
	}

	if (reasons.length === 0) return null;
	return { severity, reasons };
}

export function analyzeBashCommand(command: string): Risk | null {
	let tokens: Token[];
	try {
		tokens = shellParse(command) as Token[];
	} catch {
		// Fallback: if we can't parse, treat it as questionable
		return { severity: "medium", reasons: ["unparsed shell command (unable to analyze safely)"] };
	}

	const reasons: string[] = [];
	let severity: Severity = "medium";

	// Whole-command operator checks
	const ops = tokens.filter(isOpToken).map((t) => t.op);
	if (ops.some((op) => op === ">" || op === ">>" || op === "2>" || op === "2>>")) {
		reasons.push("shell output redirection (can overwrite files)");
		// severity stays "medium" here: redirection alone is not catastrophic.
	}
	if (ops.includes("<")) {
		reasons.push("shell input redirection (questionable)");
	}
	if (ops.includes("|")) {
		reasons.push("pipe operator (chained commands)");
	}

	// Segment analysis (split on &&, ||, ;)
	const segments = splitOnOps(tokens, ["&&", "||", ";"]);
	for (const seg of segments) {
		const segRisk = analyzeSegment(seg);
		if (!segRisk) continue;
		if (segRisk.severity === "high") severity = "high";
		for (const r of segRisk.reasons) reasons.push(r);
	}

	// De-duplicate reasons
	const uniq = [...new Set(reasons)];
	if (uniq.length === 0) return null;
	return { severity, reasons: uniq };
}

/** The Run/Abort dialog. Exported so the dialog can be driven outside a model turn. */
export async function promptRunOrAbort(
	ctx: ExtensionContext,
	command: string,
	risk: Risk,
): Promise<"run" | "abort"> {
	if (!ctx.hasUI) return "abort";

	const reasonsText = risk.reasons.map((r) => `• ${r}`).join("\n");
	const header = `Command flagged as ${risk.severity.toUpperCase()} risk:`;
	const body = `${header}\n\n${reasonsText}\n\nCommand:\n${command}`;

	const items: SelectItem[] = [
		{ value: "run", label: "Run", description: "Execute the command" },
		{ value: "abort", label: "Abort", description: "Block this command" },
	];

	const choice = await ctx.ui.custom<"run" | "abort">((tui, theme, _kb, done) => {
		const container = new Container();
		container.addChild(new DynamicBorder((s: string) => theme.fg("warning", s)));
		container.addChild(new Text(theme.fg("warning", theme.bold("Potentially destructive bash command")), 1, 0));
		container.addChild(new Text(body, 1, 0));

		const list = new SelectList(items, items.length, {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		});

		list.onSelect = (item) => done(item.value as "run" | "abort");
		list.onCancel = () => done("abort");
		container.addChild(list);

		container.addChild(new DynamicBorder((s: string) => theme.fg("warning", s)));

		return {
			render: (w) => container.render(w),
			invalidate: () => container.invalidate(),
			handleInput: (data) => {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	}, { overlay: true });

	return choice ?? "abort";
}

// PI_SUBAGENT_DEPTH is 0 (or unset) in the main session and >= 1 in spawned subagent processes.
// Behaviour branches on this: interactive prompting in the main session, headless hard-block
// for catastrophic operations in subagents (where stdin is /dev/null and no UI is available).
export function subagentDepth(env: NodeJS.ProcessEnv = process.env): number {
	const depth = Number(env.PI_SUBAGENT_DEPTH ?? "0");
	return Number.isFinite(depth) ? depth : 0;
}

export function isSubagentSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return subagentDepth(env) >= 1;
}

// FOREMAN_PI_SUBAGENT=1 marks a headless worker spawned by foreman-pi. Those
// workers run with extensions enabled so foreman-pi's own role-aware
// worker-guard loads; bash-guard must defer to it entirely (no handler at
// all), or its interactive branch auto-aborts every git command in a process
// that can never answer a prompt.
export function isForemanPiWorker(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.FOREMAN_PI_SUBAGENT === "1";
}

// Hard-block patterns for subagent (headless) mode. Criteria: unrecoverable by default AND
// unlikely to be intentional in an automated context. Fewer false positives over broad coverage —
// the interactive prompt handles the rest for main sessions.
export const HEADLESS_BLOCKED: Array<{ pattern: RegExp; reason: string }> = [
	// Recursive deletion
	{ pattern: /(?<!\bgit\s+)\brm\b[^#\n]*\s-(?:[a-zA-Z]*[rR]|-\brecursive\b)/, reason: "recursive delete (rm -r / -rf / -Rf)" },
	// Privilege escalation
	{ pattern: /\bsudo\b/, reason: "elevated privileges (sudo)" },
	// Remote code execution via pipe-to-shell
	{ pattern: /\b(curl|wget)\b[^#\n]*\|\s*(ba?sh|zsh|fish|dash|sh)\b/, reason: "pipe to shell (remote code execution)" },
	// Disk / filesystem destruction
	{ pattern: /\bmkfs/, reason: "filesystem formatting (mkfs)" },
	{ pattern: /\bnewfs_\w+/, reason: "filesystem formatting (newfs_*)" },
	{ pattern: /\bwipefs\b/, reason: "disk signature wipe" },
	{ pattern: /\bdiskutil\s+(erase|zeroDisk|secureErase|reformat)/i, reason: "destructive disk operation (diskutil)" },
	{ pattern: /\bdd\b[^#\n]*\bof=\/dev\//, reason: "raw disk write (dd of=/dev/...)" },
	{ pattern: /\b(parted|fdisk|gdisk|sgdisk)\b/, reason: "partition table management" },
	{ pattern: /\bcryptsetup\b/, reason: "disk encryption management" },
	{ pattern: /\bzpool\b/, reason: "ZFS pool management" },
	// System power
	{ pattern: /\b(shutdown|reboot|halt|poweroff)\b/, reason: "system power operation" },
	// Infrastructure teardown
	{ pattern: /\bterraform\s+destroy\b/, reason: "infrastructure teardown (terraform destroy)" },
	{ pattern: /\bkubectl\s+delete\b/, reason: "Kubernetes resource deletion" },
	{ pattern: /\baws\s+s3\s+rm\b[^#\n]*--recursive/, reason: "bulk S3 deletion (aws s3 rm --recursive)" },
	// Destructive git operations
	{ pattern: /\bgit\s+commit\b/, reason: "git commit (commits are main-session operations)" },
	{ pattern: /\bgit\s+pull\b/, reason: "git pull (pulls are main-session operations)" },
	{ pattern: /\bgit\s+push\b/, reason: "git push (pushes are main-session operations)" },
	{ pattern: /\bgit\s+reset\b[^#\n]*--hard\b/, reason: "discard all uncommitted changes (git reset --hard)" },
	{ pattern: /\bgit\s+clean\b[^#\n]*-[a-zA-Z]*f/, reason: "delete untracked files (git clean -f)" },
	{ pattern: /\bgit\s+reflog\s+expire\b/, reason: "expire reflog (removes recovery history)" },
	{ pattern: /\bgit\s+gc\b[^#\n]*--prune\b/, reason: "prune unreachable objects (git gc --prune)" },
];

// Subset of HEADLESS_BLOCKED used as the hard-block floor when bash-guard is
// disabled in an interactive (main) session. The user explicitly opts into
// autonomy here, so routine git operations (commit/pull/push) are allowed
// through; only truly catastrophic / non-recoverable patterns remain blocked.
export const MAIN_DISABLED_BLOCKED: Array<{ pattern: RegExp; reason: string }> = HEADLESS_BLOCKED.filter(
	({ pattern }) => {
		const src = pattern.source;
		return !(
			src.includes("git\\s+commit") ||
			src.includes("git\\s+pull") ||
			// Keep `git push --force` blocked but allow plain `git push`.
			src === "\\bgit\\s+push\\b"
		);
	},
);

// Warning shown via ctx.ui.setStatus when bash-guard is disabled. Pi joins all
// extension statuses on a single line sorted alphabetically by key, so:
//
// - Key has a leading space so it sorts before any letter-keyed extension,
//   guaranteeing the warning stays visible (truncateToWidth chops the right).
// - We deliberately do NOT pad the text to full width — that would push other
//   extensions' statuses off-screen via truncation.
// - Background is truecolor pure red (#FF0000) instead of the basic palette
//   color 41 (which terminals remap per theme, often appearing brown/orange).
//   Foreground is truecolor white for high contrast on pure red.
// - NBSPs (U+00A0) handle intra-warning spacing because the footer's
//   sanitizeStatusText collapses runs of ASCII spaces via / +/g.
export const BASH_GUARD_STATUS_KEY = " bash-guard";

export const ABORT_REMEMBER_MS = 60_000;

/**
 * The three main-session modes. `guard` prompts on risky commands; `auto`
 * never prompts but keeps the `MAIN_DISABLED_BLOCKED` hard-block floor;
 * `yolo` is a 100% pass-through — nothing is blocked at all. Subagent and
 * foreman-pi worker sessions never read this: their branches are fixed.
 */
export type BashGuardMode = "guard" | "auto" | "yolo";

/**
 * Where the persisted mode lives. `BASH_GUARD_MODE_FILE` overrides the path
 * (tests point it at a temp file so they stay hermetic).
 */
export function modeFilePath(env: NodeJS.ProcessEnv = process.env): string {
	return env.BASH_GUARD_MODE_FILE ?? join(homedir(), ".pi", "agent", "bash-guard.json");
}

/** Read the persisted mode, or null when the file is missing/unreadable/invalid. */
export function readPersistedMode(env: NodeJS.ProcessEnv = process.env): BashGuardMode | null {
	try {
		const file = modeFilePath(env);
		if (!existsSync(file)) return null;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const mode = parsed?.mode;
		return mode === "guard" || mode === "auto" || mode === "yolo" ? mode : null;
	} catch {
		return null;
	}
}

/** Persist a mode. Throws on I/O failure so the caller can notify the user. */
export function writePersistedMode(mode: BashGuardMode, env: NodeJS.ProcessEnv = process.env): void {
	const file = modeFilePath(env);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify({ mode })}\n`);
}

export default function (pi: ExtensionAPI) {
	// foreman-pi worker: its worker-guard owns policy here. Register nothing.
	if (isForemanPiWorker()) return;

	if (isSubagentSession()) {
		// Subagent mode: hard-block catastrophic operations, no prompting.
		pi.on("tool_call", async (event) => {
			if (!isToolCallEventType("bash", event)) return;
			const command = event.input.command;
			for (const { pattern, reason } of HEADLESS_BLOCKED) {
				if (pattern.test(command)) {
					return {
						block: true,
						reason:
							`Blocked by bash-guard: ${reason}. ` +
							"This is a non-interactive subagent session — catastrophic operations are not permitted. " +
							"Propose a safer alternative or ask the parent agent to confirm with the user.",
					};
				}
			}
		});
		return;
	}

	// Main session mode: interactive prompting.
	// Flag names are registered without the `--` prefix and read back with the
	// same bare name: pi's `getFlag` only resolves names it registered.
	pi.registerFlag("bash-guard-auto-allow", {
		description: "If set, bash-guard will not block when no UI is available (non-interactive modes).",
		type: "boolean",
		default: false,
	});

	pi.registerFlag("bash-guard-disabled", {
		description: "Start this session in auto mode (no prompts; the catastrophic hard-block floor still applies). Overrides any persisted mode for this startup only.",
		type: "boolean",
		default: false,
	});

	// Current session mode. Initialized from the persisted file on every
	// `session_start` (including `/reload`), so a persisted mode actually
	// survives restarts; the bare `/bash-guard` toggle stays session-local.
	let mode: BashGuardMode = "guard";

	function badgeFor(m: BashGuardMode): string | undefined {
		if (m === "guard") return undefined;
		return m === "yolo" ? " ⚠ YOLO " : " ⚠ BG OFF ";
	}

	function applyBadge(ctx: ExtensionContext): void {
		const label = badgeFor(mode);
		if (label === undefined) {
			ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, undefined);
			return;
		}
		const { theme } = ctx.ui;
		ctx.ui.setStatus(BASH_GUARD_STATUS_KEY, theme.bg("toolErrorBg", theme.bold(theme.fg("error", label))));
	}

	pi.on("session_start", async (event, ctx) => {
		// The CLI flag is a one-shot startup override; the persisted file applies
		// on every session start. Guard is the fallback when neither is set.
		mode = readPersistedMode() ?? "guard";
		if (event.reason === "startup" && pi.getFlag("bash-guard-disabled") === true) {
			mode = "auto";
		}
		applyBadge(ctx);
	});

	const MODE_NOTIFICATIONS: Record<BashGuardMode, string> = {
		guard: "bash-guard GUARD: prompts on risky commands.",
		auto: "bash-guard AUTO: no prompts, but the catastrophic floor is still hard-blocked. `/bash-guard guard` re-enables prompts.",
		yolo: "bash-guard YOLO: 100% pass-through — NOTHING is blocked, not even rm -rf or sudo. `/bash-guard guard` re-enables prompts.",
	};

	pi.registerCommand("bash-guard", {
		description:
			"Set bash-guard mode: /bash-guard [guard|auto|yolo|status] [persist]. Bare toggles guard ↔ the persisted (or auto) mode for this session.",
		handler: async (args, ctx) => {
			const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const persist = words.includes("persist");
			const word = words.find((w) => w !== "persist");

			if (word === "status") {
				const persisted = readPersistedMode();
				ctx.ui.notify(
					`bash-guard mode: ${mode} (session)${persisted ? `, persisted: ${persisted}` : ", nothing persisted"}.`,
					"info",
				);
				return;
			}

			let next: BashGuardMode;
			if (word === "guard" || word === "on") next = "guard";
			else if (word === "auto" || word === "off") next = "auto";
			else if (word === "yolo") next = "yolo";
			else if (word === undefined) {
				// Bare `/bash-guard persist` re-saves the current mode.
				if (persist) {
					try {
						writePersistedMode(mode);
						ctx.ui.notify(`bash-guard mode persisted as "${mode}" to ${modeFilePath()}.`, "info");
					} catch (error) {
						ctx.ui.notify(`bash-guard: could not persist mode: ${error}`, "error");
					}
					return;
				}
				// Bare toggle: guard ↔ the persisted non-guard mode (default auto).
				const persisted = readPersistedMode();
				next = mode === "guard" ? (persisted !== null && persisted !== "guard" ? persisted : "auto") : "guard";
			} else {
				ctx.ui.notify("Usage: /bash-guard [guard|auto|yolo|status] [persist]", "warning");
				return;
			}

			mode = next;
			applyBadge(ctx);
			let message = MODE_NOTIFICATIONS[next];
			if (persist) {
				try {
					writePersistedMode(next);
					message += ` Persisted to ${modeFilePath()}.`;
				} catch (error) {
					message += ` (Could not persist: ${error}.)`;
				}
			}
			ctx.ui.notify(message, next === "guard" ? "info" : "warning");
		},
	});

	// Avoid annoying retry loops: if the exact command was aborted recently, auto-block it.
	const recentlyAborted = new Map<string, number>();

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command;

		// Yolo mode: a literal 100% pass-through. The user explicitly opted into
		// unattended catastrophic operations; not even the floor applies.
		if (mode === "yolo") return;

		// Auto mode: skip interactive prompting entirely, but keep a hard-block
		// floor for catastrophic operations.
		if (mode === "auto") {
			for (const { pattern, reason } of MAIN_DISABLED_BLOCKED) {
				if (pattern.test(command)) {
					return {
						block: true,
						reason:
							`Blocked by bash-guard (auto-mode floor): ${reason}. ` +
							"This pattern is considered too destructive to run unattended in auto mode. " +
							"Switch to /bash-guard yolo to lift the floor, /bash-guard guard to confirm interactively, or propose a safer alternative.",
					};
				}
			}
			return;
		}

		const risk = analyzeBashCommand(command);
		if (!risk) return;

		const now = Date.now();
		const lastAbort = recentlyAborted.get(command);
		if (lastAbort && now - lastAbort < ABORT_REMEMBER_MS) {
			return {
				block: true,
				reason:
					"Blocked by bash-guard: command was already aborted recently. Ask the user for a safer alternative; do not retry the same command.",
			};
		}

		if (!ctx.hasUI && pi.getFlag("bash-guard-auto-allow")) {
			// Non-interactive mode: allow when explicitly requested.
			return;
		}

		const choice = await promptRunOrAbort(ctx, command, risk);
		if (choice === "run") return;

		recentlyAborted.set(command, now);
		return {
			block: true,
			reason:
				"Blocked by user via bash-guard (potentially destructive command). Ask the user for confirmation or propose a non-destructive alternative.",
		};
	});
}
