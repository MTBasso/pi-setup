/** Tests for `card.ts`: the plain-language card every subagent pane shows. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CARD_ROWS, cardLines, describeTool, formatElapsed, taskTitleOf } from "./card.ts";

describe("describeTool", () => {
	it("names what a file tool is doing with the last two path segments", () => {
		expect(describeTool("read", { path: "/home/me/repo/src/auth/session.ts" })).toBe("Reading auth/session.ts");
		expect(describeTool("edit", { path: "src/a.ts" })).toBe("Editing src/a.ts");
		expect(describeTool("write", { path: "/tmp/out.md" })).toBe("Writing tmp/out.md");
	});

	it("shows the first line of a bash command, shortened", () => {
		expect(describeTool("bash", { command: "npm test\nsecond line" })).toBe("Running npm test");
		const long = describeTool("bash", { command: `echo ${"x".repeat(200)}` });
		expect(long.length).toBeLessThan(95);
		expect(long.endsWith("…")).toBe(true);
	});

	it("has plain wording for the control tools and a readable fallback", () => {
		expect(describeTool("ask_question", {})).toBe("Asking the parent a question");
		expect(describeTool("subagent", { name: "scout" })).toBe("Starting a helper: scout");
		expect(describeTool("get_search_content", {})).toBe("Using get search content");
		expect(describeTool("read", undefined)).toBe("Reading a file");
	});
});

describe("formatElapsed", () => {
	it("is m:ss under an hour and h:mm:ss after", () => {
		expect(formatElapsed(0)).toBe("0:00");
		expect(formatElapsed(7_400)).toBe("0:07");
		expect(formatElapsed(754_000)).toBe("12:34");
		expect(formatElapsed(3_723_000)).toBe("1:02:03");
		expect(formatElapsed(-5)).toBe("0:00");
	});
});

describe("taskTitleOf", () => {
	it("takes the first meaningful line without markdown markers", () => {
		expect(taskTitleOf("\n\n## Review the auth middleware\n\nDetails…")).toBe("Review the auth middleware");
		expect(taskTitleOf("")).toBe("");
	});

	it("uses the ticket's own title when the task names a ticket file", () => {
		const dir = mkdtempSync(join(tmpdir(), "card-"));
		writeFileSync(join(dir, "03-login-form.md"), "# 03: Add the login form with validation and inline error messages everywhere\n");
		const task = `<!-- template note -->\n# Handoff: whatever\n\n## Work item\n- Ticket: ${join(dir, "03-login-form.md")}\n`;
		const title = taskTitleOf(task);
		expect(title).toMatch(/^Add the login form with validation/);
		expect(title.length).toBeLessThanOrEqual(60);
		expect(taskTitleOf("- Ticket: 03-login-form.md", dir)).toMatch(/^Add the login form/);
	});

	it("follows a 'Read <file> and do it' pointer to the brief's first sentence", () => {
		const dir = mkdtempSync(join(tmpdir(), "card-"));
		const brief = join(dir, "brief.txt");
		writeFileSync(brief, "You are implementing approved audit findings for the Solenne cleanup in the dotfiles repo (MTBasso/dotfiles). More text.\n");
		const title = taskTitleOf(`\n\nComplete your task autonomously. When finished, stop.\n\nRead ${brief} and do exactly what it says.`);
		expect(title).toMatch(/^Implementing approved audit findings/);
		expect(title.length).toBeLessThanOrEqual(60);
	});

	it("unwraps an @file prompt and reads the quoted ticket title from the brief", () => {
		const dir = mkdtempSync(join(tmpdir(), "card-"));
		const brief = join(dir, "brief-341.txt");
		writeFileSync(brief, 'TASK: ticket #341 "Palettes as data; remove Gruvbox, Catppuccin and Custom" (spec #335). Worktree: /x\n');
		const prompt = `<file name="/some/ctx/t341.md">\n\nComplete your task autonomously. When you are finished, simply stop.\n\nYou are authorised to edit files in /x ONLY. Your full brief is in ${brief}: read it.\n\nYour FINAL assistant message should summarize.\n</file>`;
		expect(taskTitleOf(prompt)).toBe("Palettes as data");
	});

	it("falls back to the ticket file name, then the handoff heading", () => {
		expect(taskTitleOf("- Ticket: board/04-fix-token-refresh.md", "/nonexistent")).toBe("fix token refresh");
		expect(taskTitleOf("<!-- x -->\n# Handoff: Refresh tokens\n\nbody")).toBe("Refresh tokens");
	});
});

describe("cardLines", () => {
	const card = {
		label: "reviewer",
		title: "Review the auth middleware",
		activity: "Reading auth/session.ts",
		state: "working" as const,
		elapsedMs: 102_000,
	};

	it("is three rows: identity and state, then the task, then the activity", () => {
		const rows = cardLines(card, 60);
		expect(rows).toHaveLength(CARD_ROWS);
		expect(rows[0]).toBe("[reviewer] · ● working · 1:42");
		expect(rows[1]).toBe("Review the auth middleware");
		expect(rows[2]).toBe("Reading auth/session.ts");
	});

	it("words the other states", () => {
		expect(cardLines({ ...card, state: "waiting" }, 60)[0]).toContain("waiting for the parent");
		expect(cardLines({ ...card, state: "done" }, 60)[0]).toContain("✓ done");
	});

	it("shortens rows to the width, dropping elapsed first on the identity row", () => {
		expect(cardLines(card, 22)[0]).toBe("[reviewer] · ● working");
		expect(cardLines(card, 12)[0]).toBe("[reviewer]");
		for (const row of cardLines(card, 14)) expect(row.length).toBeLessThanOrEqual(14);
	});

	it("falls back when there is no task or activity yet", () => {
		const rows = cardLines({ ...card, title: "", activity: "" }, 60);
		expect(rows[1]).toBe("Working on its task");
		expect(rows[2]).toBe("Starting up…");
	});

	it("keeps colour out of the width budget", () => {
		const paint = { accent: (t: string) => `<a>${t}</a>`, dim: (t: string) => t, state: (_s: string, t: string) => t, bold: (t: string) => t };
		expect(cardLines(card, 60, paint as any)[0]).toContain("<a>[reviewer]</a>");
	});
});
