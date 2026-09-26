export type OverlayTextMetrics = {
	visibleWidth: (value: string) => number;
	truncate: (value: string, width: number, ellipsis: string) => string;
};

/** Chain depth + first-glance prefix (plan: chain-sequence prefix).
 * Depth from `chainAfter` walk (caller supplies nodes), cycle-safe,
 * capped at `maxDepth`. Unknown (cleaned) deps count as root level.
 */
export type ChainNodeInput = { id: number; chainAfter: number[] | undefined };
export function chainDepths(nodes: ChainNodeInput[], maxDepth = 3): Map<number, number> {
	const byId = new Map(nodes.map((n) => [n.id, n.chainAfter ?? []]));
	const memo = new Map<number, number>();
	const visit = (id: number, stack: Set<number>): number => {
		if (memo.has(id)) return memo.get(id)!;
		if (stack.has(id)) return 0; // cycle: break, treat as root level
		const deps = byId.get(id) ?? [];
		if (deps.length === 0) { memo.set(id, 0); return 0; }
		stack.add(id);
		let max = 0;
		for (const dep of deps) {
			max = Math.max(max, byId.has(dep) ? visit(dep, stack) : 0);
		}
		stack.delete(id);
		const depth = Math.min(max + 1, maxDepth);
		memo.set(id, depth);
		return depth;
	};
	for (const n of nodes) visit(n.id, new Set());
	return memo;
}

/** Sibling branch: last id in each first-dep group gets `└─`, rest `├─`.
 * Roots share one group (branch unused — they render `◦`). Stable across
 * windowing because it runs over all tasks, not just the visible page. */
export function chainSiblingLast(nodes: ChainNodeInput[]): Map<number, boolean> {
	const groups = new Map<string, number[]>();
	for (const n of nodes) {
		const deps = n.chainAfter ?? [];
		const key = deps.length > 0 ? String(deps[0]) : "__root__";
		const list = groups.get(key) ?? [];
		list.push(n.id);
		groups.set(key, list);
	}
	const out = new Map<number, boolean>();
	for (const list of groups.values()) {
		const sorted = [...list].sort((a, b) => a - b);
		sorted.forEach((id, i) => out.set(id, i === sorted.length - 1));
	}
	return out;
}

/** Prefix for one list row: `◦ ` root, else `<indent><branch><glyph> #id[+N] `.
 * Indent = (depth-1)*2 spaces capped at 4 (no `│` continuations — they lie
 * across windowed pages). Fan-in keeps the first id only. */
export function chainRowPrefix(args: {
	chainAfter: number[] | undefined;
	depth: number;
	depGlyph: string;
	isLast: boolean;
}): string {
	const deps = args.chainAfter ?? [];
	if (deps.length === 0) return "◦ ";
	const branch = args.isLast ? "└─" : "├─";
	const first = deps[0]!;
	const fan = deps.length > 1 ? `+${deps.length - 1}` : "";
	const indent = args.depth > 1 ? "  ".repeat(Math.min(args.depth - 1, 2)) : "";
	return `${indent}${branch}${args.depGlyph} #${first}${fan} `;
}

/** Prefix-first row fit: chain context never clips, command truncates first.
 * Non-chain callers pass `""` prefix (zero noise, same as before). */
export function fitChainRow(
	command: string,
	prefix: string,
	availableWidth: number,
	metrics: OverlayTextMetrics,
): string {
	if (availableWidth <= 0) return "";
	const prefixWidth = metrics.visibleWidth(prefix);
	if (prefixWidth >= availableWidth) return metrics.truncate(prefix, availableWidth, "…");
	const commandWidth = availableWidth - prefixWidth;
	const visibleCommand = metrics.visibleWidth(command) > commandWidth
		? metrics.truncate(command, commandWidth, "…")
		: command;
	return `${prefix}${visibleCommand}`;
}

/** Keep the summary single-line while reserving space for dependency context. */
export function fitTaskSummary(
	command: string,
	dependencies: number[] | undefined,
	availableWidth: number,
	metrics: OverlayTextMetrics,
): string {
	if (availableWidth <= 0) return "";
	let relation = "";
	if (dependencies?.length) {
		const ids = dependencies.map((id) => `#${id}`).join(",");
		relation = ` · after ${ids}`;
		if (dependencies.length > 2 || metrics.visibleWidth(relation) > availableWidth) {
			relation = ` · after #${dependencies[0]}${dependencies.length > 1 ? ` +${dependencies.length - 1}` : ""}`;
		}
		if (metrics.visibleWidth(relation) > availableWidth) {
			relation = metrics.truncate(relation, availableWidth, "…");
		}
	}
	const commandWidth = Math.max(0, availableWidth - metrics.visibleWidth(relation));
	const visibleCommand = metrics.visibleWidth(command) > commandWidth
		? metrics.truncate(command, commandWidth, "…")
		: command;
	return `${visibleCommand}${relation}`;
}

/** Clip/pad row content while keeping a fixed blank inset before the border. */
export function padOverlayRow(
	value: string,
	innerWidth: number,
	rightPadding: number,
	metrics: OverlayTextMetrics,
): string {
	const contentWidth = Math.max(0, innerWidth - rightPadding);
	const clipped = metrics.visibleWidth(value) > contentWidth
		? metrics.truncate(value, contentWidth, "")
		: value;
	return clipped + " ".repeat(Math.max(0, contentWidth - metrics.visibleWidth(clipped)) + rightPadding);
}
