/**
 * Tests for the `/plan <slug>` command.
 *
 * The real handler runs against a faked `ExtensionAPI` and a faked command
 * context, over a throwaway `docs/plans/` tree — no live pi session, and no
 * real project checkout touched. What is being pinned down is the contract the
 * `plan-runner` skill depends on: exactly one `sendUserMessage`, carrying the
 * absolute plan path, with `expandPromptTemplates: true` so `/skill:` expands,
 * and *nothing sent at all* when the slug is missing, unknown or malformed.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import planCommandExtension, { listPlans, parseSlug, PLANS_DIR, resolvePlan } from "./index.ts";

type Notify = [message: string, level?: string];

interface Sent {
	content: string;
	options?: { expandPromptTemplates?: boolean };
}

function makeFake() {
	const commands: Record<string, any> = {};
	const sent: Sent[] = [];

	const pi = {
		registerCommand(name: string, options: any) {
			commands[name] = options;
		},
		sendUserMessage(content: string, options?: Sent["options"]) {
			sent.push({ content, options });
		},
	};

	return { pi, commands, sent };
}

function makeCtx(cwd: string, notified: Notify[]) {
	return {
		cwd,
		hasUI: true,
		ui: {
			notify(message: string, level?: string) {
				notified.push([message, level]);
			},
		},
	} as any;
}

/** A throwaway project root with `docs/plans/<names>.md` written out. */
function makeProject(plans: string[]): string {
	const root = mkdtempSync(join(tmpdir(), "plan-command-"));
	mkdirSync(join(root, PLANS_DIR), { recursive: true });
	for (const name of plans) writeFileSync(join(root, PLANS_DIR, `${name}.md`), `# ${name}\n`);
	return root;
}

const roots: string[] = [];
function project(plans: string[]): string {
	const root = makeProject(plans);
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Boot the extension and run `/plan <args>` once. */
async function run(cwd: string, args: string) {
	const fake = makeFake();
	planCommandExtension(fake.pi as unknown as ExtensionAPI);
	const notified: Notify[] = [];
	const handler = fake.commands.plan?.handler;
	expect(handler, "no /plan command registered").toBeTypeOf("function");
	await handler(args, makeCtx(cwd, notified));
	return { ...fake, notified };
}

describe("/plan registration", () => {
	it("registers one command, named plan, with a routing description", () => {
		const fake = makeFake();
		planCommandExtension(fake.pi as unknown as ExtensionAPI);
		expect(Object.keys(fake.commands)).toEqual(["plan"]);
		expect(fake.commands.plan.description).toMatch(/docs\/plans/);
		expect(fake.commands.plan.description).toMatch(/<slug>/);
	});
});

describe("a valid slug", () => {
	it("sends exactly one skill command with the absolute path", async () => {
		const root = project(["pi-setup-v0.1"]);
		const { sent, notified } = await run(root, "pi-setup-v0.1");

		expect(sent).toHaveLength(1);
		expect(sent[0]!.content).toBe(`/skill:plan-runner ${join(root, PLANS_DIR, "pi-setup-v0.1.md")}`);
		expect(sent[0]!.options).toEqual({ expandPromptTemplates: true });
		expect(notified.some(([message]) => message.includes("pi-setup-v0.1"))).toBe(true);
	});

	it("accepts the docs/plans/<slug>.md form the user may paste", async () => {
		const root = project(["pi-setup-v0.1"]);
		const { sent } = await run(root, "docs/plans/pi-setup-v0.1.md");
		expect(sent).toHaveLength(1);
		expect(sent[0]!.content).toContain(join(root, PLANS_DIR, "pi-setup-v0.1.md"));
	});

	it("accepts a bare slug with the .md extension", async () => {
		const root = project(["pi-setup-v0.1"]);
		const { sent } = await run(root, "  pi-setup-v0.1.md  ");
		expect(sent).toHaveLength(1);
		expect(sent[0]!.content).toContain("pi-setup-v0.1.md");
	});

	it("accepts an absolute path inside the plans directory", async () => {
		const root = project(["pi-setup-v0.1"]);
		const abs = join(root, PLANS_DIR, "pi-setup-v0.1.md");
		const { sent } = await run(root, abs);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.content).toContain(abs);
	});
});

describe("a slug that does not resolve", () => {
	it("sends nothing and lists the plans that do exist", async () => {
		const root = project(["alpha", "beta"]);
		const { sent, notified } = await run(root, "gamma");

		expect(sent).toEqual([]);
		expect(notified).toHaveLength(1);
		const [message, level] = notified[0]!;
		expect(level).toBe("warning");
		expect(message).toContain("gamma");
		expect(message).toContain("alpha, beta");
	});

	it("treats an empty argument as a usage notice", async () => {
		const root = project(["alpha"]);
		const { sent, notified } = await run(root, "   ");

		expect(sent).toEqual([]);
		expect(notified).toHaveLength(1);
		expect(notified[0]![0]).toMatch(/Usage: \/plan <slug>/);
		expect(notified[0]![0]).toContain("alpha");
	});

	it("reports an empty plans directory without sending", async () => {
		const root = project([]);
		const { sent, notified } = await run(root, "alpha");

		expect(sent).toEqual([]);
		expect(notified[0]![0]).toContain("No plans found");
	});

	it("does not crash when docs/plans does not exist at all", async () => {
		const root = mkdtempSync(join(tmpdir(), "plan-command-bare-"));
		roots.push(root);
		const { sent, notified } = await run(root, "alpha");

		expect(sent).toEqual([]);
		expect(notified[0]![0]).toContain("No plans found");
	});
});

describe("traversal and malformed input", () => {
	it("rejects parent-directory traversal instead of resolving it", async () => {
		const root = project(["alpha"]);
		writeFileSync(join(root, "secrets.md"), "# not a plan\n");

		for (const attempt of ["../secrets", "docs/plans/../../secrets", "..%2Fsecrets", "/etc/passwd"]) {
			const { sent, notified } = await run(root, attempt);
			expect(sent, `sent for ${attempt}`).toEqual([]);
			expect(notified, `notified for ${attempt}`).toHaveLength(1);
		}
	});

	it("rejects slugs with separators or leading dots", () => {
		const root = project(["alpha"]);
		for (const bad of ["", " ", "../alpha", "docs/plans/../alpha", ".hidden", "-dash", "a/b"]) {
			expect(parseSlug(bad, root), `parsed ${JSON.stringify(bad)}`).toBeUndefined();
		}
	});

	it("refuses a plan symlinked out of the plans directory", () => {
		const root = project(["alpha"]);
		const outside = join(root, "outside.md");
		writeFileSync(outside, "# outside\n");
		const link = join(root, PLANS_DIR, "linked.md");
		mkdirSync(join(root, PLANS_DIR), { recursive: true });
		try {
			symlinkSync(outside, link);
		} catch {
			// Symlinks unavailable on this filesystem; the realpath guard is
			// covered by the containment check above.
			return;
		}
		expect(resolvePlan("linked", root)).toBeUndefined();
	});
});

describe("argument completions", () => {
	it("offers the plan slugs matching the prefix", async () => {
		const root = project(["alpha", "beta"]);
		const fake = makeFake();
		planCommandExtension(fake.pi as unknown as ExtensionAPI);
		const complete = fake.commands.plan.getArgumentCompletions;

		const cwd = process.cwd();
		process.chdir(root);
		try {
			expect(complete("al")).toEqual([{ value: "alpha", label: "alpha" }]);
			expect(complete("")).toHaveLength(2);
			expect(complete("zzz")).toBeNull();
		} finally {
			process.chdir(cwd);
		}
	});
});

describe("listPlans and resolvePlan", () => {
	it("lists only .md files, sorted, without the extension", () => {
		const root = project(["beta", "alpha"]);
		writeFileSync(join(root, PLANS_DIR, "notes.txt"), "not a plan\n");
		expect(listPlans(root)).toEqual(["alpha", "beta"]);
	});

	it("resolves to the real path of an existing plan", () => {
		const root = project(["alpha"]);
		const plan = resolvePlan("alpha", root);
		expect(plan?.slug).toBe("alpha");
		expect(plan?.path).toBe(resolve(root, PLANS_DIR, "alpha.md"));
	});

	it("returns undefined for a missing plan or a bad slug", () => {
		const root = project(["alpha"]);
		expect(resolvePlan("missing", root)).toBeUndefined();
		expect(resolvePlan("../alpha", root)).toBeUndefined();
	});
});
