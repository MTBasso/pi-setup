/**
 * Tests for `column.ts`: planning how the subagent column is divided, and the
 * controller that applies it when focus moves. herdr is a fake socket that
 * models a vertical stack of panes with split ratios, so what is asserted is
 * the resulting heights, not the calls made.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPACT_ROWS } from "./card.ts";
import {
	Column,
	type LayoutNode,
	MAX_RATIO,
	MIN_RATIO,
	findColumn,
	leaves,
	nextMode,
	planResizes,
	weightsFor,
} from "./column.ts";
import { type HerdrSocket, setHerdrSocket } from "./herdr-socket.ts";

const split = (ratio: number, first: LayoutNode, second: LayoutNode): LayoutNode => ({
	type: "split",
	direction: "down",
	ratio,
	first,
	second,
});
const pane = (id: string): LayoutNode => ({ type: "pane", pane_id: id });

/** A right-leaning chain of `ids`, every split at ratio 0.5. */
function chain(ids: string[]): LayoutNode {
	const [head, ...rest] = ids;
	return rest.length === 0 ? pane(head) : split(0.5, pane(head), chain(rest));
}

/** Heights of each leaf in a vertical tree of `rows` rows. */
function heightsOfTree(node: LayoutNode, rows: number, out = new Map<string, number>()): Map<string, number> {
	if (node.type === "pane") {
		out.set(node.pane_id, rows);
		return out;
	}
	const top = rows * node.ratio;
	heightsOfTree(node.first, top, out);
	heightsOfTree(node.second, rows - top, out);
	return out;
}

/** Apply resize steps to a tree the way herdr does (a ratio delta, clamped). */
function applySteps(tree: LayoutNode, steps: ReturnType<typeof planResizes>): void {
	const touches = (node: LayoutNode, id: string, edge: "top" | "bottom"): boolean =>
		node.type === "pane" ? node.pane_id === id : touches(edge === "bottom" ? node.second : node.first, id, edge);
	const visit = (node: LayoutNode): void => {
		if (node.type === "pane") return;
		for (const step of steps) {
			if (step.direction === "down" && touches(node.first, step.pane, "bottom")) {
				node.ratio = Math.min(MAX_RATIO, node.ratio + step.amount);
			} else if (step.direction === "up" && touches(node.second, step.pane, "top")) {
				node.ratio = Math.max(MIN_RATIO, node.ratio - step.amount);
			}
		}
		visit(node.first);
		visit(node.second);
	};
	visit(tree);
}

describe("findColumn", () => {
	it("is the smallest subtree holding exactly the subagent panes", () => {
		const tree = split(0.6, pane("parent"), chain(["a", "b", "c"]));
		const column = findColumn(tree, new Set(["a", "b", "c"]));
		expect(column && leaves(column)).toEqual(["a", "b", "c"]);
	});

	it("is undefined when the subtree also holds a pane that is not ours", () => {
		const tree = split(0.5, chain(["a", "b"]), pane("user-pane"));
		expect(findColumn(tree, new Set(["a", "b", "x"]))).toBeUndefined();
		expect(findColumn(chain(["a", "b", "other"]), new Set(["a", "b"]))).toBeUndefined();
		const nested = findColumn(chain(["other", "a", "b"]), new Set(["a", "b"]));
		expect(nested && leaves(nested)).toEqual(["a", "b"]);
	});
});

describe("weightsFor", () => {
	const ids = ["a", "b", "c", "d", "e"];

	it("is equal in list view", () => {
		expect([...weightsFor(ids, 50, { kind: "list" }).values()]).toEqual([1, 1, 1, 1, 1]);
	});

	it("gives the expanded pane what card-sized stripes leave", () => {
		const w = weightsFor(ids, 54, { kind: "expanded", pane: "c" });
		expect(w.get("a")).toBe(3);
		expect(w.get("c")).toBe(54 - 4 * 3);
	});

	it("shrinks the stripes before it shrinks the expanded pane below its minimum", () => {
		const many = Array.from({ length: 18 }, (_, i) => `p${i}`);
		const w = weightsFor(many, 54, { kind: "expanded", pane: "p4" });
		expect(w.get("p0")).toBe(2);
		expect(w.get("p4")).toBe(54 - 17 * 2);
	});
});

describe("planResizes", () => {
	it("turns a lopsided column into equal slices", () => {
		const tree = chain(["a", "b", "c", "d"]);
		const rows = 40;
		for (let pass = 0; pass < 3; pass++) {
			applySteps(tree, planResizes(tree, weightsFor(["a", "b", "c", "d"], rows, { kind: "list" })));
		}
		for (const h of heightsOfTree(tree, rows).values()) expect(h).toBeCloseTo(10, 0);
	});

	it("expands one pane and back", () => {
		const ids = ["a", "b", "c", "d", "e", "f"];
		const tree = chain(ids);
		const rows = 54;
		const settle = (mode: Parameters<typeof weightsFor>[2]) => {
			for (let pass = 0; pass < 3; pass++) applySteps(tree, planResizes(tree, weightsFor(ids, rows, mode)));
		};

		settle({ kind: "expanded", pane: "d" });
		const expanded = heightsOfTree(tree, rows);
		expect(expanded.get("d")).toBeGreaterThan(30);
		for (const id of ids.filter((i) => i !== "d")) expect(expanded.get(id)).toBeGreaterThanOrEqual(2);

		settle({ kind: "list" });
		for (const h of heightsOfTree(tree, rows).values()) expect(h).toBeCloseTo(9, 0);
	});

	it("does nothing to a column that already matches, or one that is not a plain stack", () => {
		const even = chain(["a", "b"]);
		expect(planResizes(even, weightsFor(["a", "b"], 20, { kind: "list" }))).toEqual([]);
		const sideways: LayoutNode = { type: "split", direction: "right", ratio: 0.2, first: pane("a"), second: pane("b") };
		expect(planResizes(sideways, weightsFor(["a", "b"], 20, { kind: "list" }))).toEqual([]);
	});
});

describe("nextMode", () => {
	const ids = ["a", "b", "c"];
	const heights = new Map([["a", 3], ["b", 3], ["c", 40]]);

	it("expands a squeezed pane that takes focus", () => {
		expect(nextMode({ kind: "list" }, ids, "a", heights)).toEqual({ kind: "expanded", pane: "a" });
	});

	it("leaves a pane that is already large alone", () => {
		expect(nextMode({ kind: "list" }, ids, "c", heights)).toEqual({ kind: "list" });
		expect(nextMode({ kind: "expanded", pane: "c" }, ids, "c", heights)).toEqual({ kind: "expanded", pane: "c" });
	});

	it("goes back to the list when the parent (or anything else) takes focus", () => {
		expect(nextMode({ kind: "expanded", pane: "a" }, ids, "parent", heights)).toEqual({ kind: "list" });
		expect(nextMode({ kind: "expanded", pane: "a" }, ids, undefined, heights)).toEqual({ kind: "list" });
	});

	it("moves the expansion to another squeezed pane", () => {
		expect(nextMode({ kind: "expanded", pane: "a" }, ids, "b", heights)).toEqual({ kind: "expanded", pane: "b" });
	});

	it("treats exactly COMPACT_ROWS as squeezed", () => {
		const edge = new Map([["a", COMPACT_ROWS], ["b", COMPACT_ROWS + 1]]);
		expect(nextMode({ kind: "list" }, ["a", "b"], "a", edge).kind).toBe("expanded");
		expect(nextMode({ kind: "list" }, ["a", "b"], "b", edge).kind).toBe("list");
	});
});

describe("Column controller", () => {
	const ROWS = 48;
	let tree: LayoutNode;
	let focused: string;
	let events: Array<(line: Record<string, any>) => void>;
	let socket: HerdrSocket;
	const ids = ["a", "b", "c", "d", "e", "f"];

	beforeEach(() => {
		tree = split(0.6, pane("parent"), chain(ids));
		// The fake lays the parent and the column out as one vertical tree; only the column's rows matter.
		focused = "parent";
		events = [];
		socket = {
			async request(method, params: any = {}) {
				if (method === "layout.export") return { layout: { root: tree, focused_pane_id: focused } };
				if (method === "pane.layout") {
					const colRoot = (tree as any).second as LayoutNode;
					const heights = heightsOfTree(colRoot, ROWS);
					return {
						layout: {
							panes: [...heights].map(([pane_id, h]) => ({ pane_id, rect: { height: Math.round(h) } })),
						},
					};
				}
				if (method === "pane.resize") {
					applySteps(tree, [{ pane: params.pane_id, direction: params.direction, amount: params.amount }]);
					return {};
				}
				return undefined;
			},
			subscribe(_subs, onEvent) {
				events.push(onEvent);
				return () => {
					events = events.filter((e) => e !== onEvent);
				};
			},
		};
		setHerdrSocket(socket);
	});
	afterEach(() => setHerdrSocket(null));

	const columnHeights = () => heightsOfTree((tree as any).second, ROWS);
	const newColumn = () => {
		const column = new Column();
		for (const id of ids) column.add(id);
		return column;
	};
	const emit = async () => {
		for (const e of events) e({ event: "pane.focused" });
		await new Promise((r) => setTimeout(r, 120));
	};

	it("equalizes the column when reconciled", async () => {
		const column = newColumn();
		await column.reconcile();
		for (const h of columnHeights().values()) expect(h).toBeCloseTo(8, 0);
	});

	it("expands a squeezed pane when it takes focus, and restores the list when the parent does", async () => {
		const column = newColumn();
		column.watch();
		await column.reconcile();
		// Six panes in 48 rows is 8 each: right at the squeezed threshold.
		expect(columnHeights().get("c")).toBeLessThanOrEqual(COMPACT_ROWS);

		focused = "c";
		await emit();
		expect(columnHeights().get("c")).toBeGreaterThan(30);
		expect(column.mode).toEqual({ kind: "expanded", pane: "c" });

		focused = "parent";
		await emit();
		for (const h of columnHeights().values()) expect(h).toBeCloseTo(8, 0);
		expect(column.mode).toEqual({ kind: "list" });
		column.reset();
	});

	it("stops following focus once reset", () => {
		const column = newColumn();
		column.watch();
		expect(events).toHaveLength(1);
		column.reset();
		expect(events).toHaveLength(0);
	});

	it("drops panes that are gone from the tree", async () => {
		const column = newColumn();
		tree = split(0.6, pane("parent"), chain(ids.filter((i) => i !== "b")));
		await column.reconcile();
		expect(column.panes).not.toContain("b");
		expect(column.panes).toHaveLength(5);
	});

	it("survives a herdr that cannot answer", async () => {
		setHerdrSocket({ request: async () => undefined, subscribe: () => () => {} });
		const column = newColumn();
		await expect(column.reconcile()).resolves.toBeUndefined();
	});
});
