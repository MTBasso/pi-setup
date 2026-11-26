import test from "node:test";
import assert from "node:assert/strict";
import { assessPrompt, isExemptCwd, classifyCommand, contextBand, extractPaths, findOverlap } from "./assess.ts";

test("quick asks are trivial", () => {
	assert.equal(assessPrompt("just fix the typo in the readme").size, "trivial");
	assert.equal(assessPrompt("add a margin to the header").size, "trivial");
});
test("questions are not build intent", () => {
	assert.equal(assessPrompt("how does the auth middleware work?").buildIntent, false);
	assert.equal(assessPrompt("explain why we add a retry here").buildIntent, false);
});
test("broad multi-part asks are large", () => {
	const t = "Migrate the entire app to the new API.\n1. users\n2. billing\n3. admin\n4. emails\nAlso rewrite the tests";
	const a = assessPrompt(t);
	assert.equal(a.size, "large");
	assert.equal(a.buildIntent, true);
});
test("exempt cwd", () => {
	assert.equal(isExemptCwd("/home/null/dotfiles/home/.config/x", "/home/null"), true);
	assert.equal(isExemptCwd("/home/null/.pi/agent", "/home/null"), true);
	assert.equal(isExemptCwd("/home/null/Code/increMon", "/home/null"), false);
	assert.equal(isExemptCwd("/home/null/dotfilesX", "/home/null"), false);
});
test("command classification", () => {
	assert.equal(classifyCommand("git add -A && git commit -m x"), "commit");
	assert.equal(classifyCommand("git push origin main"), "push");
	assert.equal(classifyCommand("gh pr create --fill"), "pr");
	assert.equal(classifyCommand("npm test"), "test");
	assert.equal(classifyCommand("cd x && ./test.sh"), "test");
	assert.equal(classifyCommand("echo git push"), null);
	assert.equal(classifyCommand("ls"), null);
});
test("context bands", () => {
	assert.equal(contextBand(50_000), -1);
	assert.equal(contextBand(100_000), 0);
	assert.equal(contextBand(260_000), 2);
});
test("path overlap ignores docs", () => {
	const a = extractPaths("Touches src/lib/email.ts and docs/plans/x.md, FOREMAN_MEMORY.md");
	const b = extractPaths("Edit src/lib/email.ts then docs/plans/x.md");
	assert.deepEqual(findOverlap(a, b), ["src/lib/email.ts"]);
	assert.deepEqual(findOverlap(extractPaths("src/a.ts"), extractPaths("src/b.ts")), []);
});
