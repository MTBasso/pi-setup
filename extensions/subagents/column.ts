/**
 * The subagent column: the stack of panes to the right of the parent session.
 *
 * Two behaviours live here.
 *
 * - **List view.** Every subagent gets an equal slice of the column. Each new
 *   subagent splits the tallest pane, and the splits are then re-weighted so the
 *   slices stay equal. Many panes means short panes; below
 *   {@link COMPACT_ROWS} rows a child draws only its card (`child.ts`).
 * - **Expanded view.** Focus a squeezed pane and it takes nearly the whole
 *   column, the others shrink to a card-sized stripe. Focus the parent (or
 *   anything outside the column) and the list view returns. herdr has no such
 *   feature (`pane.zoom` hides the parent too), so it is built from herdr's
 *   own primitives: `pane.focused` events and `pane.resize`.
 *
 * herdr limits what is possible, and the planning below works inside it:
 * a split's ratio is clamped to [0.1, 0.9], `pane.resize` only moves a split by
 * a delta, and there is no minimum pane size (a pane can reach 0 rows).
 *
 * The planning functions are pure; {@link Column} drives them through
 * {@link HerdrSocket}.
 */
import { CARD_ROWS, COMPACT_ROWS } from "./card.ts";
import { getHerdrSocket } from "./herdr-socket.ts";

// ── layout tree ──

export interface PaneNode {
	type: "pane";
	pane_id: string;
}
export interface SplitNode {
	type: "split";
	direction: "right" | "down";
	ratio: number;
	first: LayoutNode;
	second: LayoutNode;
}
export type LayoutNode = PaneNode | SplitNode;

/** herdr clamps every split ratio to this range. */
export const MIN_RATIO = 0.1;
export const MAX_RATIO = 0.9;

/** Rows the expanded pane keeps at least, however many stripes there are. */
const EXPANDED_MIN_ROWS = 12;
/** Ratio differences smaller than this are not worth a resize call. */
const RATIO_TOLERANCE = 0.02;

export function leaves(node: LayoutNode): string[] {
	return node.type === "pane" ? [node.pane_id] : [...leaves(node.first), ...leaves(node.second)];
}

/**
 * The smallest subtree holding every pane in `panes` — the column. `undefined`
 * when that subtree also holds anything else (the user rearranged the tab) or
 * when a pane is missing.
 */
export function findColumn(root: LayoutNode, panes: ReadonlySet<string>): LayoutNode | undefined {
	if (panes.size === 0) return undefined;
	const covers = (node: LayoutNode): boolean => {
		const have = new Set(leaves(node));
		for (const pane of panes) if (!have.has(pane)) return false;
		return true;
	};
	const smallest = (node: LayoutNode): LayoutNode | undefined => {
		if (!covers(node)) return undefined;
		if (node.type === "split") return smallest(node.first) ?? smallest(node.second) ?? node;
		return node;
	};
	const found = smallest(root);
	if (!found) return undefined;
	return leaves(found).every((pane) => panes.has(pane)) ? found : undefined;
}

/** Every split in the column is a `down` split, or the column is not one we can plan. */
function isVertical(node: LayoutNode): boolean {
	return node.type === "pane" || (node.direction === "down" && isVertical(node.first) && isVertical(node.second));
}

// ── weights ──

export type ColumnMode = { kind: "list" } | { kind: "expanded"; pane: string };

/**
 * How many rows each pane should get. List view is equal; expanded view gives
 * the focused pane what the stripes leave over.
 */
export function weightsFor(panes: readonly string[], totalRows: number, mode: ColumnMode): Map<string, number> {
	const weights = new Map<string, number>();
	if (mode.kind === "expanded" && panes.includes(mode.pane) && panes.length > 1) {
		const others = panes.length - 1;
		const stripe = Math.max(1, Math.min(CARD_ROWS, Math.floor((totalRows - EXPANDED_MIN_ROWS) / others)));
		for (const pane of panes) weights.set(pane, pane === mode.pane ? Math.max(1, totalRows - stripe * others) : stripe);
		return weights;
	}
	for (const pane of panes) weights.set(pane, 1);
	return weights;
}

export interface ResizeStep {
	pane: string;
	direction: "up" | "down";
	/** Change in the split's ratio, always positive. */
	amount: number;
}

function bottomLeaf(node: LayoutNode): string {
	return node.type === "pane" ? node.pane_id : bottomLeaf(node.second);
}
function topLeaf(node: LayoutNode): string {
	return node.type === "pane" ? node.pane_id : topLeaf(node.first);
}

/**
 * The `pane.resize` calls that move every split of `column` to the ratio
 * `weights` ask for. A split's boundary is moved from a pane that touches it:
 * the bottom-most leaf of the upper side (`down` grows the upper side) or the
 * top-most leaf of the lower side (`up` shrinks it).
 *
 * Empty when the column is not a plain vertical stack, or already there.
 */
export function planResizes(column: LayoutNode, weights: ReadonlyMap<string, number>): ResizeStep[] {
	if (!isVertical(column)) return [];
	const steps: ResizeStep[] = [];
	const sum = (node: LayoutNode) => leaves(node).reduce((total, pane) => total + (weights.get(pane) ?? 1), 0);
	const visit = (node: LayoutNode): void => {
		if (node.type === "pane") return;
		const wanted = Math.min(MAX_RATIO, Math.max(MIN_RATIO, sum(node.first) / sum(node)));
		const delta = wanted - node.ratio;
		if (Math.abs(delta) >= RATIO_TOLERANCE) {
			steps.push(
				delta > 0
					? { pane: bottomLeaf(node.first), direction: "down", amount: delta }
					: { pane: topLeaf(node.second), direction: "up", amount: -delta },
			);
		}
		visit(node.first);
		visit(node.second);
	};
	visit(column);
	return steps;
}

/**
 * Which mode the column should be in, given where focus is. A squeezed pane in
 * focus expands; the parent (or anything else outside the column) in focus goes
 * back to the list; a pane that is already large changes nothing.
 */
export function nextMode(
	current: ColumnMode,
	panes: readonly string[],
	focused: string | undefined,
	heights: ReadonlyMap<string, number>,
): ColumnMode {
	if (!focused || !panes.includes(focused)) return { kind: "list" };
	if (panes.length < 2) return { kind: "list" };
	if (current.kind === "expanded" && current.pane === focused) return current;
	return (heights.get(focused) ?? 0) <= COMPACT_ROWS ? { kind: "expanded", pane: focused } : current;
}

// ── controller ──

const SETTLE_PASSES = 3;
const EVENT_DEBOUNCE_MS = 60;

/** Sum of the heights of `panes` in a `pane.layout` result. */
export function heightsOf(layout: any): Map<string, number> {
	const heights = new Map<string, number>();
	const panes = layout?.layout?.panes;
	if (!Array.isArray(panes)) return heights;
	for (const entry of panes) {
		const id = entry?.pane_id;
		const height = entry?.rect?.height;
		if (typeof id === "string" && typeof height === "number") heights.set(id, height);
	}
	return heights;
}

export class Column {
	/** Subagent panes in the column. */
	panes: string[] = [];
	mode: ColumnMode = { kind: "list" };

	private running = false;
	private again = false;
	private appliedKey = "";
	private stopWatching: (() => void) | undefined;
	private debounce: ReturnType<typeof setTimeout> | undefined;

	reset(): void {
		this.panes = [];
		this.mode = { kind: "list" };
		this.appliedKey = "";
		this.stopWatching?.();
		this.stopWatching = undefined;
		if (this.debounce) clearTimeout(this.debounce);
		this.debounce = undefined;
	}

	add(pane: string): void {
		this.panes.push(pane);
		this.appliedKey = "";
	}

	/** Follow focus and pane closes so the column reacts to clicks. Idempotent. */
	watch(): void {
		if (this.stopWatching) return;
		this.stopWatching = getHerdrSocket().subscribe([{ type: "pane.focused" }, { type: "pane.closed" }], () => {
			if (this.debounce) return;
			this.debounce = setTimeout(() => {
				this.debounce = undefined;
				void this.reconcile();
			}, EVENT_DEBOUNCE_MS);
			this.debounce.unref?.();
		});
	}

	/**
	 * Bring the column in line with the current mode and focus. Serialized: a
	 * call during a run schedules exactly one more run after it.
	 */
	async reconcile(): Promise<void> {
		if (this.running) {
			this.again = true;
			return;
		}
		this.running = true;
		try {
			do {
				this.again = false;
				await this.reconcileOnce();
			} while (this.again);
		} catch {
			// Layout is cosmetic: never let it surface as an error.
		} finally {
			this.running = false;
		}
	}

	private async reconcileOnce(): Promise<void> {
		if (this.panes.length === 0) return;
		const socket = getHerdrSocket();
		const exported = await socket.request("layout.export", { pane_id: this.panes[0] });
		const root: LayoutNode | undefined = exported?.layout?.root;
		if (!root) return;

		const alive = new Set(leaves(root));
		this.panes = this.panes.filter((pane) => alive.has(pane));
		if (this.panes.length === 0) {
			this.reset();
			return;
		}

		const heights = heightsOf(await socket.request("pane.layout", { pane_id: this.panes[0] }));
		const focused: string | undefined = exported?.layout?.focused_pane_id;
		this.mode = nextMode(this.mode, this.panes, focused, heights);

		const key = `${this.mode.kind === "expanded" ? this.mode.pane : "list"}|${this.panes.join(",")}`;
		if (key === this.appliedKey) return;

		const total = this.panes.reduce((sum, pane) => sum + (heights.get(pane) ?? 0), 0);
		const weights = weightsFor(this.panes, total, this.mode);
		const members = new Set(this.panes);

		let tree: LayoutNode | undefined = root;
		for (let pass = 0; pass < SETTLE_PASSES && tree; pass++) {
			const column = findColumn(tree, members);
			if (!column) return;
			const steps = planResizes(column, weights);
			if (steps.length === 0) break;
			for (const step of steps) {
				await socket.request("pane.resize", { pane_id: step.pane, direction: step.direction, amount: step.amount });
			}
			tree = (await socket.request("layout.export", { pane_id: this.panes[0] }))?.layout?.root;
		}
		this.appliedKey = key;
	}
}
