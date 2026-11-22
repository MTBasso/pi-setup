/**
 * `/plan <slug>` — the one slash command this package adds.
 *
 * It does exactly three things: resolve `docs/plans/<slug>.md`, refuse (with
 * the list of plans that do exist) when it cannot, and otherwise hand the
 * absolute path to the `plan-runner` skill through `pi.sendUserMessage` with
 * `expandPromptTemplates: true`, which is what makes `/skill:<name>` expand
 * into that skill's instructions plus the path as its argument.
 *
 * Why a command at all: every other workflow in this package is a skill the
 * model picks on its own. Running a plan is the one thing the user starts
 * deliberately, and it takes an argument — the plan to run — so it earns a
 * command instead of being guessed from the conversation.
 *
 * The command is deliberately dumb: no preflight probing, no plan parsing, no
 * status reading. `plan-runner` owns all of that once it is running.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Where plans live, relative to the project root. */
export const PLANS_DIR = join("docs", "plans");

/** The skill the command hands off to. Must match `skills/plan-runner/SKILL.md`. */
export const PLAN_RUNNER_SKILL = "plan-runner";

/**
 * A plan slug is a single path segment ending in `.md`: letters, digits,
 * dots, dashes and underscores. Anything with a separator, a `..` or a NUL is
 * not a slug, and rejecting it here is what keeps `/plan ../../etc/passwd`
 * from resolving at all.
 */
const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ResolvedPlan {
	/** Absolute path to the plan file. */
	path: string;
	/** The bare slug, without directory or extension. */
	slug: string;
}

/**
 * Turn the raw command argument into a slug. Accepts `slug`, `slug.md`,
 * `docs/plans/slug.md` and an absolute path inside the plans directory;
 * returns `undefined` for anything that is not one of those (including
 * traversal attempts, which must never reach the filesystem).
 */
export function parseSlug(raw: string, cwd: string): string | undefined {
	let arg = raw.trim();
	if (arg === "") return undefined;

	// An absolute path is only allowed when it points inside this project's
	// plans directory; reduce it to its basename and let the containment check
	// in resolvePlan() decide.
	if (isAbsolute(arg)) {
		const plansDir = resolve(cwd, PLANS_DIR);
		const abs = resolve(arg);
		if (relative(plansDir, abs).startsWith("..")) return undefined;
		arg = abs.slice(plansDir.length + 1);
		if (arg.includes(sep)) return undefined;
	} else if (arg.startsWith(`${PLANS_DIR}/`)) {
		arg = arg.slice(PLANS_DIR.length + 1);
	}

	if (arg.toLowerCase().endsWith(".md")) arg = arg.slice(0, -3);
	if (!SLUG_PATTERN.test(arg)) return undefined;
	return arg;
}

/** The `.md` plan files in the plans directory, sorted; empty when it is missing. */
export function listPlans(cwd: string): string[] {
	const dir = join(cwd, PLANS_DIR);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.map((name) => name.slice(0, -3))
		.filter((slug) => SLUG_PATTERN.test(slug))
		.sort();
}

/**
 * Resolve a slug to an existing plan file inside `<cwd>/docs/plans/`.
 * Returns `undefined` when the slug is malformed, the file is missing, or the
 * resolved real path escaped the plans directory (a symlink out of it).
 */
export function resolvePlan(slug: string, cwd: string): ResolvedPlan | undefined {
	if (!SLUG_PATTERN.test(slug)) return undefined;
	const plansDir = resolve(cwd, PLANS_DIR);
	const path = resolve(plansDir, `${slug}.md`);
	if (!existsSync(path) || !statSync(path).isFile()) return undefined;
	// Follow symlinks: a link pointing outside the plans directory is not a plan.
	const real = realpathSync(path);
	const rel = relative(realpathSync(plansDir), real);
	if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
	return { path: real, slug };
}

/** Quote an argument for the skill command when it contains whitespace. */
function quoteArg(value: string): string {
	return /\s/.test(value) ? JSON.stringify(value) : value;
}

function notifyPlans(ctx: ExtensionCommandContext, prefix: string): void {
	const plans = listPlans(ctx.cwd);
	const hint =
		plans.length > 0
			? `Available plans: ${plans.join(", ")}.`
			: `No plans found in ${PLANS_DIR}/.`;
	ctx.ui.notify(`${prefix} ${hint}`, plans.length > 0 ? "warning" : "info");
}

export default function planCommandExtension(pi: ExtensionAPI): void {
	pi.registerCommand("plan", {
		description: "Run an approved plan from docs/plans/ end to end (/plan <slug>).",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items = listPlans(process.cwd()).map((slug) => ({
				value: slug,
				label: slug,
			}));
			const filtered = items.filter((item) => item.value.startsWith(prefix.trim()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const slug = parseSlug(args ?? "", ctx.cwd);
			if (slug === undefined) {
				notifyPlans(ctx, `Usage: /plan <slug> (a file in ${PLANS_DIR}/).`);
				return;
			}

			const plan = resolvePlan(slug, ctx.cwd);
			if (!plan) {
				notifyPlans(ctx, `No plan at ${PLANS_DIR}/${slug}.md.`);
				return;
			}

			ctx.ui.notify(`Running plan ${slug}.`, "info");
			pi.sendUserMessage(`/skill:${PLAN_RUNNER_SKILL} ${quoteArg(plan.path)}`, {
				expandPromptTemplates: true,
			});
		},
	});
}
