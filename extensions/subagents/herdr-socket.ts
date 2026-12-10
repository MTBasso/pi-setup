/**
 * The herdr socket API, for the two things the CLI cannot do: read a tab's
 * layout tree (`layout.export`) and follow events (`events.subscribe`).
 *
 * One injectable seam, like {@link HerdrRunner} in `herdr.ts`, so `column.ts`
 * is tested against a fake herdr. Every operation degrades rather than throws:
 * a request that fails resolves `undefined`, a dropped subscription reconnects.
 *
 * Wire format: newline-delimited JSON over the unix socket at
 * `$HERDR_SOCKET_PATH`. A request is `{id, method, params}` and is answered by
 * one `{id, result}` or `{id, error}` line. `events.subscribe` is answered by an
 * acknowledgement line and then pushes one line per event.
 */
import { connect } from "node:net";

export interface HerdrSocket {
	/** The `result` object of one request, or `undefined` when it failed. */
	request(method: string, params?: Record<string, unknown>): Promise<Record<string, any> | undefined>;
	/**
	 * Follow events. `onEvent` runs for every pushed line (never the
	 * acknowledgement). Returns the function that ends the subscription.
	 */
	subscribe(subscriptions: Array<Record<string, unknown>>, onEvent: (line: Record<string, any>) => void): () => void;
}

const REQUEST_TIMEOUT_MS = 5000;
const RECONNECT_MS = 3000;

function socketPath(): string | undefined {
	return process.env.HERDR_SOCKET_PATH || undefined;
}

function parseLine(line: string): Record<string, any> | undefined {
	try {
		const value = JSON.parse(line);
		return value && typeof value === "object" ? value : undefined;
	} catch {
		return undefined;
	}
}

const nodeSocket: HerdrSocket = {
	request(method, params = {}) {
		const path = socketPath();
		if (!path) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const conn = connect(path);
			let buffer = "";
			let settled = false;
			const finish = (value: Record<string, any> | undefined) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				conn.destroy();
				resolve(value);
			};
			const timer = setTimeout(() => finish(undefined), REQUEST_TIMEOUT_MS);
			timer.unref?.();
			conn.on("connect", () => conn.write(`${JSON.stringify({ id: "pi-setup", method, params })}\n`));
			conn.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				const end = buffer.indexOf("\n");
				if (end === -1) return;
				const reply = parseLine(buffer.slice(0, end));
				finish(reply && !reply.error ? (reply.result ?? undefined) : undefined);
			});
			conn.on("error", () => finish(undefined));
			conn.on("close", () => finish(undefined));
		});
	},

	subscribe(subscriptions, onEvent) {
		const path = socketPath();
		if (!path) return () => {};
		let stopped = false;
		let conn: ReturnType<typeof connect> | undefined;
		let retryTimer: ReturnType<typeof setTimeout> | undefined;

		const open = () => {
			if (stopped) return;
			const c = connect(path);
			conn = c;
			c.unref();
			let buffer = "";
			let acknowledged = false;
			c.on("connect", () =>
				c.write(`${JSON.stringify({ id: "pi-setup-sub", method: "events.subscribe", params: { subscriptions } })}\n`),
			);
			c.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const raw of lines) {
					const line = parseLine(raw);
					if (!line) continue;
					if (!acknowledged) {
						acknowledged = true;
						continue;
					}
					onEvent(line);
				}
			});
			const retry = () => {
				if (stopped || retryTimer) return;
				retryTimer = setTimeout(() => {
					retryTimer = undefined;
					open();
				}, RECONNECT_MS);
				retryTimer.unref?.();
			};
			c.on("error", retry);
			c.on("close", retry);
		};

		open();
		return () => {
			stopped = true;
			if (retryTimer) clearTimeout(retryTimer);
			conn?.destroy();
		};
	},
};

let current: HerdrSocket = nodeSocket;

/** Swap the socket (tests). Pass `null` to restore the real one. */
export function setHerdrSocket(next: HerdrSocket | null): void {
	current = next ?? nodeSocket;
}

export function getHerdrSocket(): HerdrSocket {
	return current;
}
