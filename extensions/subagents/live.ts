/**
 * Registry of subagents that are running right now, persisted one file each so
 * a replacement session (handoff, /new, /reload) can re-attach to children that
 * outlived the session that launched them.
 *
 * An entry is "adoptable" by the process that owns it (a session replaced in
 * the same pi process) or by anyone once the owner process is gone (pi
 * restarted). Entries owned by another live pi are left alone.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface LiveEntry {
	id: string;
	name: string;
	task: string;
	agent?: string;
	surface: string;
	startTime: number;
	sessionFile: string;
	launchScriptFile?: string;
	ownerPid: number;
}

export function liveDir(): string {
	return join(process.env.PI_SUBAGENT_LIVE_DIR || join(homedir(), ".pi", "agent", "subagents-live"));
}

const fileFor = (id: string) => join(liveDir(), `${id.replace(/[^\w.-]/g, "_")}.json`);

export function writeLive(entry: Omit<LiveEntry, "ownerPid">): void {
	try {
		mkdirSync(liveDir(), { recursive: true });
		writeFileSync(fileFor(entry.id), JSON.stringify({ ...entry, ownerPid: process.pid }));
	} catch {
		// Best effort: without it the child simply can't be adopted later.
	}
}

export function removeLive(id: string): void {
	try {
		rmSync(fileFor(id), { force: true });
	} catch {}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		return err?.code === "EPERM";
	}
}

/** Entries this process may take over. Stale files (dead owner, gone session) are skipped. */
export function readAdoptable(): LiveEntry[] {
	const dir = liveDir();
	if (!existsSync(dir)) return [];
	const out: LiveEntry[] = [];
	for (const f of readdirSync(dir)) {
		if (!f.endsWith(".json")) continue;
		try {
			const e = JSON.parse(readFileSync(join(dir, f), "utf8")) as LiveEntry;
			if (!e?.id || !e.surface || !e.sessionFile) continue;
			if (e.ownerPid === process.pid || !pidAlive(e.ownerPid)) out.push(e);
		} catch {}
	}
	return out;
}
