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
			// Cap the walk itself, not just the return value (OCR
			// medium): max only grows, so breaking at cap is exact
			// and bounds recursion on pathological chains.
			if (max >= maxDepth) break;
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

/** Group chain members (plan row 4): `chainId`, else `chainAfter`,
 * else ancestor-of-member so the root stays with its chain. Returns
 * groups in first-seen order, members topo (depth-then-id); the depth
 * map is shared with the row prefix so grouping never disagrees with
 * the `◦`/`├─`/`└─` render. Pure metadata scan, no daemon call. */
export type ChainGroup = { key: string; shortId: string; memberIds: number[] };
export function chainGroups(
	nodes: Array<ChainNodeInput & { chainId?: string }>,
	depths: Map<number, number>,
): { groups: ChainGroup[]; memberIds: Set<number> } {
	const byId = new Map(nodes.map((n) => [n.id, n]));
	const memberIds = new Set<number>();
	const direct = new Set<number>();
	for (const n of nodes) {
		if (n.chainId || (n.chainAfter && n.chainAfter.length > 0)) {
			direct.add(n.id);
			memberIds.add(n.id);
		}
	}
	// Ancestor roots: any dep of a member that exists locally joins.
	const queue = [...memberIds];
	while (queue.length > 0) {
		const id = queue.shift()!;
		for (const dep of byId.get(id)?.chainAfter ?? []) {
			if (!byId.has(dep) || memberIds.has(dep)) continue;
			memberIds.add(dep);
			queue.push(dep);
		}
	}
	// Assign: chainId wins, else first-dep root walk, else solo id.
	const rootOf = (id: string | number, seen = new Set<string | number>()): string => {
		if (seen.has(id)) return String(id);
		seen.add(id);
		const node = byId.get(id as number);
		if (!node) return String(id);
		if (node.chainId) return `id:${node.chainId}`;
		const deps = node.chainAfter ?? [];
		if (deps.length === 0) return `solo:${id}`;
		return rootOf(deps[0]!, seen);
	};
	const buckets = new Map<string, number[]>();
	for (const id of memberIds) {
		const node = byId.get(id)!;
		const key = node.chainId ? `id:${node.chainId}` : direct.has(id) ? rootOf(id) : rootOf(id);
		const list = buckets.get(key) ?? [];
		list.push(id);
		buckets.set(key, list);
	}
	const groups: ChainGroup[] = [...buckets.entries()].map(([key, ids]) => {
		ids.sort((a, b) => (depths.get(a) ?? 0) - (depths.get(b) ?? 0) || a - b);
		const first = byId.get(ids[0]!)!;
		const shortId = (first.chainId ?? buckets.size > 1 ? first.chainId ?? key : key)
				.replace(/^id:/, "")
				.replace(/^solo:/, "")
				.slice(0, 8);
		return { key, shortId, memberIds: ids };
	});
	groups.sort((a, b) => a.memberIds[0]! - b.memberIds[0]!);
	return { groups, memberIds };
}

/** Downstream links of one id (reverse `chainAfter` scan, session-local).
 * Sorted ascending: the smallest is the `→` step target. */
export function downstreamIds(nodes: ChainNodeInput[], id: number): number[] {
	return nodes
		.filter((n) => (n.chainAfter ?? []).includes(id))
		.map((n) => n.id)
		.sort((a, b) => a - b);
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
