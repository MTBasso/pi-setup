/**
 * Tests for the skills/ and references/ trees.
 *
 * Two kinds of check:
 *  1. the skills actually load through pi's own loader (`loadSkillsFromDir`),
 *     so a bad name or a missing description fails here rather than as a warning
 *     at startup;
 *  2. the retired orchestrator-mode vocabulary cannot creep back in — no skill or
 *     reference may mention `foreman_delegate`, `orchestrator mode`, `/foreman`,
 *     `foreman-status` or `safe_bash`.
 *
 * The `run-tickets` skill is additionally checked for the contract its callers rely on:
 * model-invocable, delegates through `subagent`, keeps the status-line and
 * reviewer-before-shipper rules, and links only to reference files that exist.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { formatSkillsForPrompt, loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { PACKAGE_ROOT } from "./agents.ts";

const SKILLS_DIR = path.join(PACKAGE_ROOT, "skills");
const REFERENCES_DIR = path.join(PACKAGE_ROOT, "references");

/** Every `*.md` under a directory, recursively (the package has no build step). */
function markdownFiles(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...markdownFiles(full));
		else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
	}
	return out.sort();
}

const rel = (file: string) => path.relative(PACKAGE_ROOT, file).split(path.sep).join("/");
const read = (file: string) => fs.readFileSync(file, "utf-8");

/** Skill directories that ship in this package (a dir with a SKILL.md). */
const skillDirs = fs.existsSync(SKILLS_DIR)
	? fs
			.readdirSync(SKILLS_DIR, { withFileTypes: true })
			.filter((e) => e.isDirectory() && fs.existsSync(path.join(SKILLS_DIR, e.name, "SKILL.md")))
			.map((e) => e.name)
			.sort()
	: [];

const loadResult = loadSkillsFromDir({ dir: SKILLS_DIR, source: "package" });

describe("skills load through pi's loader", () => {
	it("finds every skill directory on disk", () => {
		expect(skillDirs.length).toBeGreaterThan(0);
		expect(loadResult.skills.map((s) => s.name).sort()).toEqual(skillDirs);
	});

	it("reports no diagnostics (valid names and descriptions)", () => {
		expect(loadResult.diagnostics).toEqual([]);
	});

	it("gives every skill the same name as its directory and a routing description", () => {
		for (const skill of loadResult.skills) {
			expect(path.basename(skill.baseDir)).toBe(skill.name);
			expect(skill.name).toMatch(/^[a-z0-9-]+$/);
			// "Helps with X" is not a routing description; require a real sentence.
			expect(skill.description.length).toBeGreaterThanOrEqual(80);
			expect(skill.description).toMatch(/\./);
			expect(fs.existsSync(skill.filePath)).toBe(true);
		}
	});

	it("keeps the board skills explicit-only and the helper skills model-invocable", () => {
		const byName = (n: string) => loadResult.skills.find((s) => s.name === n);
		// run-tickets and to-tickets are steps the user starts on purpose.
		expect(byName("run-tickets")?.disableModelInvocation).toBe(true);
		expect(byName("to-tickets")?.disableModelInvocation).toBe(true);
		expect(byName("project-memory")?.disableModelInvocation).toBe(false);

		const prompt = formatSkillsForPrompt(loadResult.skills, "read");
		expect(prompt).toContain("project-memory");
	});

	it("points package.json's pi.skills at the directory under test", () => {
		const manifest = JSON.parse(read(path.join(PACKAGE_ROOT, "package.json")));
		expect(manifest.pi.skills).toEqual(["./skills"]);
		expect(manifest.files).toContain("skills");
		expect(manifest.files).toContain("references");
	});
});

describe("run-tickets skill contract", () => {
	const runTickets = path.join(SKILLS_DIR, "run-tickets", "SKILL.md");
	const body = fs.existsSync(runTickets) ? read(runTickets) : "";

	it("delegates through the subagent tools, not a mode", () => {
		expect(body).toContain("subagent({ agent, name, task");
		expect(body).toContain("subagent_message({ name, message })");
		// The tool returns an ack; the result arrives as a message.
		expect(body).toMatch(/fire-and-forget/i);
		expect(body).toMatch(/do not poll|never poll/i);
	});

	it("keeps the status-line, overlap, review and rulings rules", () => {
		expect(body).toContain("[PENDING]");
		expect(body).toContain("[DONE]");
		expect(body).toContain("[BLOCKED]");
		expect(body).toMatch(/overlap check/i);
		expect(body).toMatch(/Never merge a diff you have not read/);
		expect(body).toContain("Verdict: approve");
		expect(body).toMatch(/Never dispatch `shipper` without a `reviewer`/);
		expect(body).toMatch(/Rulings, not stalls/);
		expect(body).toMatch(/Ruling: <what you decided>/);
	});

	it("names the roster roles it dispatches", () => {
		for (const role of ["ticket-builder", "merger", "qa", "qa-bugfix", "reviewer", "shipper"]) {
			expect(body).toContain(role);
		}
	});

	it("links only to reference files that exist", () => {
		const linked = [...body.matchAll(/`references\/([^`]+\.md)`/g)].map((m) => m[1] as string);
		expect(linked.length).toBeGreaterThan(0);
		for (const file of new Set(linked)) {
			expect(fs.existsSync(path.join(REFERENCES_DIR, file)), `missing references/${file}`).toBe(true);
		}
	});

	it("adds the language line itself, since nothing appends a footer any more", () => {
		expect(body).toMatch(/User language:/);
	});
});

describe("reference files", () => {
	const shipped = markdownFiles(REFERENCES_DIR).map((f) => path.basename(f));

	it("carries over the references the workflow needs", () => {
		for (const file of [
			"architecture-audit.md",
			"code-review-discipline.md",
			"using-worktrees.md",
		]) {
			expect(shipped).toContain(file);
		}
	});

	it("leaves behind the orchestrator-mode references", () => {
		for (const file of [
			"foreman-audit.md",
			"foreman-delegation.md",
			"diagnosing-a-run.md",
			"guardrail-troubleshooting.md",
			"orchestrator-mode.md",
			"worker-guard.md",
		]) {
			expect(shipped).not.toContain(file);
		}
	});
});

describe("drift lint", () => {
	// The retired vocabulary. `FOREMAN_MEMORY.md` and the `FOREMAN_*` env vars are
	// deliberately kept, so `foreman` on its own is not banned — only these forms.
	const banned: Array<[string, RegExp]> = [
		["foreman_delegate", /foreman_delegate/i],
		["orchestrator mode", /orchestrator[\s-]*mode/i],
		["/foreman command", /\/foreman\b/i],
		["foreman-status", /foreman-status/i],
		["safe_bash", /safe_bash/i],
	];

	const files = [...markdownFiles(SKILLS_DIR), ...markdownFiles(REFERENCES_DIR)];

	it("scans the skills and references trees", () => {
		expect(files.length).toBeGreaterThanOrEqual(skillDirs.length + 3);
	});

	it("mentions no retired vocabulary in any skill or reference", () => {
		const hits: string[] = [];
		for (const file of files) {
			const text = read(file);
			for (const [label, pattern] of banned) {
				if (pattern.test(text)) hits.push(`${rel(file)}: ${label}`);
			}
		}
		expect(hits).toEqual([]);
	});
});
