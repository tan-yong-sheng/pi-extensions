// chain-graph.ts
//
// Flat-graph chain context for bg-tasks tail notifications (Step 2, C4).
// Shared traversal + rendering behind buildGraph / collectAncestors: walk `chain:` ancestry,
// emit one `<task-N>` block per id in topo order, relationships as `<after>`
// edges. Each id appears once (no fan-in duplication); only successful
// terminal results enter the graph — failed predecessors kill the chain
// (notified separately), silent links carry nothing.
//
// Settled in grilling rounds 1+2 (2026-09-24):
//   - Split ship: Delivery stamps output onto pending blobs; the graph
//     reads stamped blobs only — never the daemon. The graph is pure
//     in-process: daemon-free, clock-free, deterministic.
//   - Three injected readers (label, pending blob, live task snapshot):
//     tests inject scripts, prod wires real stores. The graph never
//     imports a store — one adapter per reader would be hypothetical-seam
//     territory; three readers sharing one call shape earn the interface.
//   - Tail-time log re-read stays OUT (R2Q2 verdict): Delivery owns capture
//     + stamping policy. A sync daemon read inside a pure module would
//     punch a hole through the seam the split was drawn to create.
//
// Depth notes: callers learn two calls (buildGraph for tail blocks, collectAncestors for the walk alone). Cap, topo order,
// fan-in dedup, per-link output bound, silent/failed exclusion — all
// inside. Tests drive the interface with scripted readers; no daemon, no
// clock, no Delivery instance required.

import {
	isFailedTask,
	normalizeTask,
	taskState,
	type PueueTask,
} from "./task-state.ts";
import { taskMetadata } from "./task-label.ts";
import type { PendingEntry } from "./delivery.ts";
import { boundedText } from "../lib/prompt-cache.ts";
import { stripTerminalEscapes } from "./terminal-escapes.ts";
// L1: per-link char budget for the push path — same 4000 default as the
// input path's CHAIN_BLOCK_MAX_CHARS (chain-inputs.ts), named here so
// this module stays cycle-free (chain-inputs imports buildGraph).

export type GraphReaders = {
	readLabel: (numericId: number) => { chainAfter?: number[]; chainId?: string; isTail?: boolean; completionInstruction?: string; onCompletion?: string; isTerminalSuccess: boolean } | undefined;
	readPending: (numericId: number) => PendingEntry | undefined;
	readSnapshot: (numericId: number) => PueueTask | undefined;
};

export type GraphOptions = {
	maxTasks?: number;
	maxLines?: number;
	escapeXml?: (value: unknown) => string;
};

// Documented defaults for the graph caps; graphMaxTasks()/graphMaxLines()
// are the live env-driven path. Kept intentionally as named constants.
export const CHAIN_GRAPH_DEFAULT_MAX_TASKS = 10;
// See above: paired default, kept intentionally.
export const CHAIN_GRAPH_DEFAULT_MAX_LINES = 15;
// L1: per-link char budget for rendered <task-N> output (mirrors the
// input path's CHAIN_BLOCK_MAX_CHARS = 4000 in chain-inputs.ts).
export const CHAIN_GRAPH_BLOCK_MAX_CHARS = 4_000;

export function graphMaxLines(raw: unknown = process.env.BG_TASKS_LOG_LINES): number {
	const n = typeof raw === "string" ? Number(raw) : Number(raw);
	return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : CHAIN_GRAPH_DEFAULT_MAX_LINES;
}

function defaultEscapeXml(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

type LinkView = {
	id: number;
	status: string;
	command: string;
	output: string;
	instruction?: string;
	after: number[];
};

function linkFromTask(task: PueueTask, sessionId: string, output: string, chainAfter?: number[], instruction?: string): LinkView | null {
	const meta = taskMetadata(task);
	const status = taskState(task);
	if (status.state !== "done" || status.result !== "success") return null;
	// Chain-first (U4): non-tail forward links RENDER despite their forced
	// silent wake — U3 stamps their output for exactly this walk. Plain
	// silent (no chainId) still carries nothing to inherit. The tail's own
	// block is rendered by the notifier, not here.
	if (meta.onCompletion === "silent" && !meta.chainId) return null;
	if (isFailedTask(task)) return null;
	const normalized = normalizeTask(task, sessionId);
	const note = instruction ?? (typeof meta.completionInstruction === "string" && meta.completionInstruction ? meta.completionInstruction : undefined);
	return {
		id: task.id,
		status: status.result ?? status.state,
		command: String(normalized.command ?? ""),
		output,
		...(note ? { instruction: note } : {}),
		after: chainAfter ?? meta.chainAfter ?? [],
	};
}

function linkFromPending(pending: PendingEntry, chainAfter?: number[], instruction?: string): LinkView | null {
	if ((pending.result ?? "success") !== "success") return null;
	// Chain-first (U4): mirror of the snapshot rule — forward non-tail blobs
	// render (stamped output); plain-silent blobs stay excluded.
	if (pending.onCompletion === "silent" && !pending.chainId) return null;
	return {
		id: pending.id,
		status: pending.result ?? "success",
		command: pending.command ?? "",
		output: typeof pending.output === "string" ? pending.output : "",
		...(instruction ?? pending.completionInstruction ? { instruction: (instruction ?? pending.completionInstruction)! } : {}),
		after: chainAfter ?? pending.chainAfter ?? [],
	};
}

// The one `<task-N>` renderer (grilling candidate C2): both surfaces —
// the tail-notification graph and the dispatch-time prompt prefix —
// render through it, so tag drift becomes impossible. Output arrives
// pre-shaped (callers own slicing/bounding); an `output` field that is
// present — even empty — renders the tag, undefined omits it.
// The id is numeric-only (OCR review): ids come from daemon task ids /
// chain lists, never from free text, so a non-numeric id is a bug —
// fail the block rather than interpolate it into the tag name.
export type TaskBlockFields = {
	id: number;
	status: string;
	command: string;
	/** Pre-shaped output; undefined omits the tag entirely. */
	output?: string;
	completionInstruction?: string;
	after?: number[];
};

export function renderTaskBlock(fields: TaskBlockFields, escapeXml: (value: unknown) => string): string[] {
	// M1: strip terminal escapes from every task-derived field before
	// XML-escaping (blocks reach a display:true sink via formatOutput).
	return [
		`  <task-${fields.id}>`,
		`    <status>${escapeXml(stripTerminalEscapes(String(fields.status)))}</status>`,
		`    <command>${escapeXml(stripTerminalEscapes(fields.command))}</command>`,
		...(fields.output !== undefined ? [`    <output>${escapeXml(stripTerminalEscapes(fields.output))}</output>`] : []),
		...(fields.completionInstruction ? [`    <completion-instruction>${escapeXml(stripTerminalEscapes(fields.completionInstruction))}</completion-instruction>`] : []),
		...(fields.after && fields.after.length > 0 ? [`    <after>${fields.after.map((id) => `pueue:${id}`).join(",")}</after>`] : []),
		`  </task-${fields.id}>`,
	];
}

/** Shared truncation marker for both `<task-N>` surfaces. */
export function truncatedBlock(maxTasks: number): string {
	return `  <truncated>ancestry exceeds ${maxTasks} tasks — see bg_task status per id</truncated>`;
}

export function graphMaxTasks(raw: unknown = process.env.BG_TASKS_CHAIN_GRAPH_MAX): number {
	const n = typeof raw === "string" ? Number(raw) : Number(raw);
	return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : CHAIN_GRAPH_DEFAULT_MAX_TASKS;
}

export type AncestorWalk = { ordered: number[]; truncated: boolean };

// Shared traversal: BFS from the tail's `chain:` deps through their own
// edges → full ancestry, topo order, each id once (no fan-in duplication).
// Edges come from the label first (daemon truth), then the pending blob.
// Vetoed ids (silent/failed in any source) still expand: the veto applies
// to *rendering*, not to the walk — a dead link's own ancestors may still
// hold live results worth inheriting. (chainId affects render inclusion in
// linkFromTask/linkFromPending, not the walk — the walk follows edges.)
export function collectDescendants(
	rootId: number,
	readers: DescendantReaders,
	maxTasks: number = graphMaxTasks(),
): AncestorWalk {
	// Forward mirror of collectAncestors: scan the session snapshot for
	// tasks whose chainAfter contains a known member, BFS outward from
	// the root, topo order (upstream before downstream), each id once.
	// Daemon labels are truth (scan first); pending blobs cover
	// daemon-cleaned links the same way ancestors do.
	const seen = new Set<number>([rootId]);
	const ordered: number[] = [];
	const frontier = [rootId];
	let capped = false;
	while (frontier.length > 0 && !capped) {
		const current = frontier.shift()!;
		for (const id of readers.scanSession()) {
			if (seen.has(id)) continue;
			const deps = readers.readDeps(id);
			if (!deps || !deps.includes(current)) continue;
			seen.add(id);
			if (ordered.length >= maxTasks) { capped = true; break; }
			ordered.push(id);
			frontier.push(id);
		}
	}
	// Truncated when the cap cut output (not when the walk merely
	// drained: seen-aware, same contract as collectAncestors).
	return { ordered, truncated: capped };
}

export type DescendantReaders = {
	scanSession: () => number[];
	readDeps: (numericId: number) => number[] | undefined;
};

export function collectAncestors(
	tail: PueueTask,
	readers: GraphReaders,
	maxTasks: number = graphMaxTasks(),
): AncestorWalk {
	const depIds = taskMetadata(tail).chainAfter ?? [];
	const seen = new Set<number>([tail.id]);
	const ordered: number[] = [];
	const frontier = [...depIds];
	while (frontier.length > 0 && ordered.length < maxTasks) {
		const id = frontier.shift()!;
		if (seen.has(id)) continue;
		seen.add(id);
		const label = readers.readLabel(id);
		const pending = readers.readPending(id);
		const snapshot = readers.readSnapshot(id);
		if (!label && !pending && !snapshot) continue; // cleaned/vanished: skip, don't break the rest
		ordered.push(id);
		const chainOf = label?.chainAfter ?? pending?.chainAfter ?? [];
		for (const dep of chainOf) if (!seen.has(dep)) frontier.push(dep);
	}
	return { ordered, truncated: frontier.some(
		(id) => !seen.has(id) && (readers.readLabel(id) ?? readers.readPending(id) ?? readers.readSnapshot(id)) !== undefined,
	) };
}

export function buildGraph(
	tail: PueueTask,
	sessionId: string,
	readers: GraphReaders,
	options: GraphOptions = {},
): string[] {
	const depIds = taskMetadata(tail).chainAfter ?? [];
	if (depIds.length === 0) return [];
	const maxTasks = options.maxTasks ?? graphMaxTasks();
	const maxLines = options.maxLines ?? graphMaxLines();
	const escapeXml = options.escapeXml ?? defaultEscapeXml;

	// Walk the ancestry (edges only — no rendering) via the shared
	// traversal so dispatch-time input collection reuses it exactly.
	const { ordered, truncated } = collectAncestors(tail, readers, maxTasks);
	const blocks: string[] = [];
	for (const id of ordered) {
		// Snapshot first (live daemon truth), then the stamped blob. Output
		// comes from the stamped blob only — Delivery owns capture policy.
		// Either source vetoes: a failed/silent verdict in snapshot OR blob
		// excludes the link (a stale blob must not resurrect a dead link).
		// Labels supply edges + notes (daemon truth for ancestry); blobs
		// supply stamped output. The label is read here (not only in the
		// fallback) so blob-sourced links inherit live edges.
		const snapshot = readers.readSnapshot(id);
		const pending = readers.readPending(id);
		const label = readers.readLabel(id);
		let link: LinkView | null = null;
		const snapshotLink = snapshot
			? linkFromTask(snapshot, sessionId, typeof pending?.output === "string" ? pending.output : "", label?.chainAfter, label?.completionInstruction)
			: null;
		const pendingLink = pending ? linkFromPending(pending, label?.chainAfter, label?.completionInstruction) : null;
		if (snapshot && !snapshotLink) continue;
		if (pending && !pendingLink) continue;
		link = snapshotLink ?? pendingLink;
		// Label-only fallback: the task left the daemon AND the blob (cleaned
		// after delivery), but the label still records the edge + note. The
		// block carries no output — honest about what survives.
		if (!link) {
			if (label?.isTerminalSuccess && label.onCompletion !== "silent") {
				link = {
					id,
					status: "success",
					command: "",
					output: "",
					...(label.completionInstruction ? { instruction: label.completionInstruction } : {}),
					after: label.chainAfter ?? [],
				};
			}
		}
		if (!link) continue;
		blocks.push(...renderTaskBlock({
			id: link.id,
			status: link.status,
			command: link.command,
			// Presence rule preserved: render iff the raw output is truthy,
			// with the per-link line cap AND char cap applied before it
			// crosses (L1: a single multi-MB line must not flood the
			// follow-up body; same 4000 budget as the input path).
			...(link.output ? { output: boundedText(link.output.split("\n").slice(-maxLines).join("\n"), CHAIN_GRAPH_BLOCK_MAX_CHARS, `task-${link.id} output`) } : {}),
			...(link.instruction ? { completionInstruction: link.instruction } : {}),
			after: link.after,
		}, escapeXml));
	}
	if (truncated) blocks.push(truncatedBlock(maxTasks));
	return blocks;
}
