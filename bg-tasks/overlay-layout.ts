import { stripTerminalEscapes } from "./terminal-escapes.ts";

export type OverlayTextMetrics = {
	visibleWidth: (value: string) => number;
	truncate: (value: string, width: number, ellipsis: string) => string;
	/** Split `value` into display lines of at most `width` columns. Injected
	 * like the other two so this module stays free of any pi-tui import. */
	wrap: (value: string, width: number) => string[];
};

/** Rows one wrapped Details field may occupy (grill Q4/Q8). Details shares a
 * single 24-row window with the log output, so an unbounded field would push
 * `Status` out of view. */
export const DETAIL_FIELD_MAX_ROWS = 4;

/** The three fit policies behind the seam. Each owns its own rules so a caller
 * cannot apply the wrong one:
 *
 * - `fitRow`   — one line. A list row cannot hold a newline.
 * - `fitField` — a labelled block, wrapped, capped, hanging-indented.
 * - `fitBody`  — an unlabelled block, wrapped, uncapped.
 *
 * All three strip terminal escapes first (grill Q10): task-derived text reaches
 * a display:true sink and must not drive the terminal.
 *
 * All three take `availableWidth` as the TOTAL columns the returned row(s) may
 * occupy, and each reserves its own prefix out of that budget. Callers pass the
 * content width they have, not a pre-reduced one.
 */

/** One-line policy (grill Q7): take the FIRST line, then truncate.
 *
 * The first-line step is load-bearing, not cosmetic. `truncate` measures with
 * `visibleWidth`, which passes a literal `\n` straight through — so a
 * multi-line command reaching a one-row cell returns a string containing a
 * newline, and a raw newline inside a single TUI row tears the border box and
 * the column grid. Taking the first line also keeps the row honest: it never
 * presents a three-line script as a single command.
 *
 * First line only, never joined with spaces: collapsing to one line would
 * invent a command that does not exist on disk. */
export function fitRow(value: string, availableWidth: number, metrics: OverlayTextMetrics): string {
	if (availableWidth <= 0) return "";
	const firstLine = stripTerminalEscapes(value).split("\n")[0]!.trim();
	return metrics.visibleWidth(firstLine) > availableWidth
		? metrics.truncate(firstLine, availableWidth, "…")
		: firstLine;
}

/** One-line summary of possibly multi-line text, for char-budget row formats
 * that promise one physical line (the model-visible sibling of `fitRow`, same
 * Q7(b) policy, no display width available to fit against):
 * - first line only, never joined — collapsing would invent a command;
 * - a cut lands *inside* `maxChars` (ellipsis + dropped-line suffix included)
 *   and never mid-surrogate-pair;
 * - dropped lines are counted: ` (+N lines)` — the cut is never silent.
 *
 * Does not strip escapes: model-visible paths keep raw text today (the
 * recorded escape gap), and stripping is scoped separately. */
export function firstLineSummary(value: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	const lines = value.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	// Leading blanks are not content: the summary shows the first NON-EMPTY
	// line (chain-inputs summarises raw task output, which often starts with
	// blank lines), while the dropped count covers ALL omitted source lines
	// so the cut is never silent. `droppedIdx` is the index of the shown line.
	let droppedIdx = 0;
	while (droppedIdx < lines.length && lines[droppedIdx]!.trim() === "") droppedIdx++;
	const dropped = Math.max(0, lines.length - 1);
	const suffix = dropped > 0 ? ` (+${dropped} lines)` : "";
	const first = lines[droppedIdx] ?? "";
	// A budget narrower than the suffix cannot show both. Emitting the suffix
	// anyway overflows the budget by the whole suffix — which is what tears a
	// list row — so keep the ellipsis, which still signals that content was
	// cut, and drop the count.
	if (suffix.length >= maxChars) return "…";
	const budget = maxChars - suffix.length;
	if (first.length <= budget) return first + suffix;
	const cut = first.slice(0, budget - 1);
	// Never split an astral pair — same guard class as cutSafely in lib/.
	const safe = /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
	return safe + "…" + suffix;
}

/** Labelled field: wraps every line, hangs continuations under the value
 * column, and caps at `maxRows` with an ellipsis on the last row it keeps. */
export function fitField(
	label: string,
	value: string,
	availableWidth: number,
	metrics: OverlayTextMetrics,
	maxRows: number = DETAIL_FIELD_MAX_ROWS,
): string[] {
	if (availableWidth <= 0 || maxRows <= 0) return [];
	const prefix = ` ${label}`;
	// Row = prefix + one space + value, so the value gets what is left. Getting
	// this wrong is what made the original hand-rolled version overflow.
	const valueWidth = Math.max(1, availableWidth - metrics.visibleWidth(prefix) - 1);
	const continuation = " ".repeat(metrics.visibleWidth(prefix) + 1);
	const wrapped = metrics.wrap(stripTerminalEscapes(value ?? ""), valueWidth);
	if (wrapped.length === 0) return [];
	const rows = wrapped.length > maxRows ? wrapped.slice(0, maxRows) : wrapped;
	if (wrapped.length > maxRows) {
		// Cap is on ROWS, not characters, because the constraint is the shared
		// row window. Ellipsise the last kept row rather than the whole value,
		// reserving a column for the marker: appending first and truncating to
		// `valueWidth` drops the ellipsis entirely when the row is already full,
		// which silently removes the only signal that the field was cut.
		const last = rows[maxRows - 1]!;
		rows[maxRows - 1] = metrics.visibleWidth(last) + 1 > valueWidth
			? `${metrics.truncate(last, valueWidth - 1, "")}…`
			: `${last}…`;
	}
	return rows.map((line, i) => (i === 0 ? `${prefix} ${line}` : `${continuation}${line}`));
}

/** Unlabelled body (log output, error banner): wraps, no row cap. Callers that
 * need a byte bound apply their own before calling — the log path already
 * bounds with `boundedText`. */
export function fitBody(value: string, availableWidth: number, metrics: OverlayTextMetrics): string[] {
	if (availableWidth <= 0) return [];
	// One column goes to the leading space this policy owns.
	const valueWidth = Math.max(1, availableWidth - 1);
	return metrics.wrap(stripTerminalEscapes(value ?? ""), valueWidth).map((line) => ` ${line}`);
}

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
	return `${prefix}${fitRow(command, availableWidth - prefixWidth, metrics)}`;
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
	return `${fitRow(command, commandWidth, metrics)}${relation}`;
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
	for (const n of nodes) {
		if (n.chainId || (n.chainAfter && n.chainAfter.length > 0)) {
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
		const key = node.chainId ? `id:${node.chainId}` : rootOf(id);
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
