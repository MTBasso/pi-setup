/**
 * Pure heuristics for the guardrails extension. No pi imports, no I/O, so they
 * can be unit-tested with `node --test`.
 */
import { homedir } from "node:os";
import { sep } from "node:path";

export type Size = "trivial" | "medium" | "large";

export interface PromptAssessment {
	size: Size;
	buildIntent: boolean;
	score: number;
	reasons: string[];
}

const BUILD_VERBS = /\b(implement|build|add|create|make|write|migrate|rewrite|refactor|integrate|set up|develop|replace|port)\b/gi;
const SCOPE_WORDS =
	/\b(entire|whole|everything|from scratch|full[- ]?(app|stack|site|system|rewrite)|rewrite|migrat(e|ion)|overhaul|end[- ]to[- ]end|all of (the|our)|every (page|route|screen|endpoint))\b/i;
const QUICK_WORDS = /\b(quick|just|tiny|typo|small (fix|change|tweak)|one[- ]liner|rename|bump)\b/i;
const QUESTION_START = /^\s*(how|what|why|where|when|which|explain|show|list|review|research|compare|summari[sz]e|can you (explain|tell|show))\b/i;

/** Rough read of how big a request is. Deliberately conservative: false positives annoy. */
export function assessPrompt(text: string): PromptAssessment {
	const words = text.trim().split(/\s+/).filter(Boolean).length;
	const reasons: string[] = [];
	let score = 0;

	const buildIntent = !QUESTION_START.test(text) && /\b(implement|build|add|create|make|write|migrate|rewrite|refactor|integrate|set up|develop|replace|port|fix)\b/i.test(text);

	if (QUICK_WORDS.test(text) && words < 80) return { size: "trivial", buildIntent, score: 0, reasons: ["marked quick"] };

	if (SCOPE_WORDS.test(text)) {
		score += 2;
		reasons.push("broad-scope wording");
	}
	const listItems = text.split("\n").filter((l) => /^\s*(\d+[.)]|[-*])\s+\S/.test(l)).length;
	if (listItems >= 4) {
		score += 2;
		reasons.push(`${listItems} list items`);
	}
	const verbs = new Set((text.match(BUILD_VERBS) ?? []).map((v) => v.toLowerCase()));
	if (verbs.size >= 3) {
		score += 1;
		reasons.push(`${verbs.size} distinct build verbs`);
	}
	if (words > 300) {
		score += 2;
		reasons.push(`${words} words`);
	} else if (words > 150) {
		score += 1;
		reasons.push(`${words} words`);
	}

	const size: Size = score >= 3 ? "large" : score >= 2 ? "medium" : "trivial";
	return { size, buildIntent, score, reasons };
}

/** Places where quick, low-ceremony work is expected: dotfiles, pi config, ~/.config, /tmp scratch. */
export function isExemptCwd(cwd: string, home: string = homedir()): boolean {
	const p = cwd.endsWith(sep) ? cwd.slice(0, -1) : cwd;
	const under = (dir: string) => p === dir || p.startsWith(dir + sep);
	return (
		p === home ||
		under(`${home}${sep}.pi`) ||
		under(`${home}${sep}.config`) ||
		under(`${home}${sep}.claude`) ||
		under(`${home}${sep}dotfiles`) ||
		under("/tmp")
	);
}

export type CommandKind = "commit" | "push" | "pr" | "test" | null;

/** Classify one bash command line. Looks at each `&&`/`;`/`|` segment. */
export function classifyCommand(cmd: string): CommandKind {
	const segs = cmd.split(/&&|;|\|\||\n/).map((s) => s.trim());
	let kind: CommandKind = null;
	for (const s of segs) {
		if (/^(sudo\s+)?gh\s+pr\s+(create|merge)\b/.test(s)) return "pr";
		if (/^git\s+(-C\s+\S+\s+)?push\b/.test(s)) return "push";
		if (/^git\s+(-C\s+\S+\s+)?commit\b/.test(s)) kind = kind ?? "commit";
		if (
			/^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|check|lint|typecheck)\b/.test(s) ||
			/^(npx\s+)?(vitest|jest|tsc|pyright|ruff|eslint|playwright)\b/.test(s) ||
			/^(\.\/)?test\.sh\b/.test(s) ||
			/^(python3?\s+-m\s+)?pytest\b/.test(s) ||
			/^(cargo|go)\s+test\b/.test(s) ||
			/^just\s+(test|check)\b/.test(s)
		)
			kind = kind ?? "test";
	}
	return kind;
}

/** Context-size bands, in tokens. The first is Pocock's "smart zone" ceiling. */
export const CONTEXT_BANDS = [100_000, 150_000, 250_000, 400_000];

/** Highest band the usage has crossed, or -1 when below the first. */
export function contextBand(tokens: number): number {
	let band = -1;
	for (let i = 0; i < CONTEXT_BANDS.length; i++) if (tokens >= CONTEXT_BANDS[i]) band = i;
	return band;
}

const PATH_RE = /(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]{1,6}\b|\b[\w-]+\.(?:ts|tsx|js|jsx|py|qml|css|html|sh|toml|json|rs|go)\b/g;
const IGNORE_PATH = /\.(md|txt)$|(^|\/)(docs|references|templates)\//i;

/** Source-ish file paths a handoff says it will touch. Docs and plan files are ignored: every task mentions those. */
export function extractPaths(task: string): string[] {
	const out = new Set<string>();
	for (const m of task.match(PATH_RE) ?? []) {
		const p = m.replace(/^\.\//, "");
		if (!IGNORE_PATH.test(p)) out.add(p);
	}
	return [...out];
}

/** Paths in both lists, treating a path as overlapping with its parent directory entries too. */
export function findOverlap(a: string[], b: string[]): string[] {
	return a.filter((p) => b.includes(p));
}

export const BUILDER_AGENTS = new Set(["frontend-dev", "backend-dev", "plan-step-builder", "qa-bugfix", "implementer"]);
