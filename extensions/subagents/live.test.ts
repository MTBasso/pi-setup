import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { readAdoptable, removeLive, writeLive } from "./live.ts";

const base = { id: "a1", name: "n", task: "t", surface: "p1", startTime: 1, sessionFile: "/tmp/s.jsonl" };

beforeEach(() => {
	process.env.PI_SUBAGENT_LIVE_DIR = mkdtempSync(join(tmpdir(), "live-"));
});

it("adopts entries owned by this process and removes them", () => {
	writeLive(base);
	expect(readAdoptable().map((e) => e.id)).toEqual(["a1"]);
	removeLive("a1");
	expect(readAdoptable()).toEqual([]);
});

it("skips entries owned by another live process", () => {
	writeLive(base);
	const dir = process.env.PI_SUBAGENT_LIVE_DIR!;
	require("node:fs").writeFileSync(join(dir, "b.json"), JSON.stringify({ ...base, id: "b", ownerPid: 1 }));
	expect(readAdoptable().map((e) => e.id)).toEqual(["a1"]);
});
