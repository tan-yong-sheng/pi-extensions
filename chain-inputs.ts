// chain-inputs.ts
//
// Chain-input readers shared by the overlay and subagent dispatch (C3).
// Two consumers, one module: the `/tasks` overlay "Chain inputs" row
// (blob-only summaries) and the subagent successor prompt prefix
// (daemon log reads + stamped blobs). Before C3 both lived in index.ts
// and subagent.ts reached them via dynamic `await import("./index.ts")`
// (the fallow-confirmed cycle). Now both cross this interface with an
// injected backend; index.ts binds the real adapters once.
//
// Depth notes: callers learn chainInputSummaries + collectChainInput.
// Blob shape, ancestry walk, per-block bounds, and the one-call-per-id
// daemon rule stay inside.

import { boundedText } from "../lib/prompt-cache.ts";
import {
	collectAncestors,
	graphMaxLines,
	graphMaxTasks,
	type GraphReaders,
} from "./chain-graph.ts";
import type { PendingEntry } from "./delivery.ts";
import { extractSubagentFinalOutput } from "./subagent-output.ts";
import type { PueueTask } from "./task-state.ts";

export type ChainInputOptions = {
	maxTasks?: number;
	maxLines?: number;
	maxCharsPerBlock?: number;
};

// Per-block byte budget for assembled chain input (coderabbit finding 4):
// line caps alone cannot bound a JSON log with megabyte lines. Total stays
// bounded by maxTasks * per-block (default 10 x 4k = 40k).
export const CHAIN_BLOCK_MAX_CHARS = 4_000;

/** Backend seam: blob reads (Delivery-owned stamped output), daemon log
 * reads (dispatch-time input collection), XML escaping. Prod wires the
 * real stores + `pueue log`; tests inject scripts. */
export type ChainInputsBackend = {
	blob: (numericId: number) => PendingEntry | undefined;
	readLog: (numericId: number) => Promise<string | undefined>;
	escapeXml: (value: unknown) => string;
};

function labelView(blob: PendingEntry | undefined, sessionId: string) {
	if (blob?.sessionId !== sessionId) return undefined;
	return {
		chainAfter: blob.chainAfter,
		chainId: blob.chainId,
		isTail: blob.isTail,
		completionInstruction: blob.completionInstruction,
		onCompletion: blob.onCompletion,
		isTerminalSuccess: (blob.result ?? "success") === "success",
	};
}

// Scoped Details "Chain inputs" row (plan Next §5): one summary line per
// upstream link in topo order — `#id status · command preview → output
// first line` + instruction. Blob-only (Delivery-owned stamped output);
// the overlay never re-reads the daemon log. Mirrors the linkFrom*
// silent-vs-chainId rule (plain `silent` excluded, `chainId` non-tail
// included); still-running predecessors render honest `output pending`.
export function chainInputSummaries(
	task: PueueTask,
	sessionId: string | undefined,
	backend: ChainInputsBackend,
	maxTasks: number = graphMaxTasks(),
): Array<{ id: number; line: string }> {
	if (!sessionId) return [];
	const readers = {
		readLabel: (numericId: number) => labelView(backend.blob(numericId), sessionId),
		readPending: (numericId: number) => {
			const blob = backend.blob(numericId);
			return blob?.sessionId === sessionId ? blob : undefined;
		},
		readSnapshot: (_numericId: number) => undefined,
	};
	const { ordered } = collectAncestors(task, readers, maxTasks);
	const out: Array<{ id: number; line: string }> = [];
	for (const id of ordered) {
		const blob = backend.blob(id);
		if (blob?.sessionId !== sessionId) continue;
		// Non-terminal predecessors (no stamped result yet) are still
		// running: show pending, never a success default.
		const terminal = blob.result !== undefined;
		if (terminal && blob.result !== "success") continue;
		if (blob.onCompletion === "silent" && !blob.chainId) continue;
		const cmd = (blob.command ?? "").split("\n")[0]!.slice(0, 60);
		const usable = typeof blob.output === "string" ? blob.output.split("\n").filter((line) => line.trim() !== "") : [];
		const firstLine = usable[0]?.slice(0, 80) ?? (terminal ? "(no output)" : "output pending");
		const status = blob.result ?? "pending";
		const note = blob.completionInstruction ? ` · ${blob.completionInstruction.slice(0, 60)}` : "";
		out.push({ id, line: `#${id} ${status} · ${cmd} → ${firstLine}${note}` });
	}
	return out;
}

// Subagent chain-input (plan.md Next §1, input side): when a SUBAGENT
// successor dispatches with `after:` deps, collect the ancestors' pueue
// logs as a prompt prefix — the same `<task-N>` blocks the tail push
// renders, bounded the same way (LOG_LINES/link, graphMaxTasks cap +
// truncation marker, failed/silent/vanished excluded — all inside
// buildGraph). Bash successors get nothing (no env/stdin mutation).
//
// Reads are daemon-side by necessity (input collection happens at
// dispatch, before the predecessors complete — stamped blobs don't exist
// yet; the R2Q2 tail-time verdict covers the push path only). The
// multi-id `pueue log` bug (one active id in the set poisons the finished
// ones with an I/O error) forces one call PER id — never batch. Cost is
// bounded: ≤10 daemon calls per subagent dispatch, best-effort (a missing
// log means "no context yet", never a dispatch failure).
export async function collectChainInput(
	sessionId: string | undefined,
	afterList: readonly number[],
	chainId: string | undefined,
	backend: ChainInputsBackend,
	options: ChainInputOptions = {},
): Promise<string[]> {
	if (!sessionId || afterList.length === 0 || !afterList.every((id) => Number.isSafeInteger(id) && id >= 0)) return [];
	const maxTasks = options.maxTasks ?? graphMaxTasks();
	const maxLines = options.maxLines ?? graphMaxLines();
	const pseudoTail = { id: -1, label: `pi-session:${sessionId};completion:follow-up;chain:${afterList.join(",")}${chainId ? `;chainid:${chainId}` : ""}` } as PueueTask;
	const readers = {
		readLabel: (numericId: number) => labelView(backend.blob(numericId), sessionId),
		readPending: (numericId: number) => {
			const blob = backend.blob(numericId);
			return blob?.sessionId === sessionId ? blob : undefined;
		},
		readSnapshot: (_numericId: number) => undefined,
	};
	const { ordered, truncated } = collectAncestors(pseudoTail, readers, maxTasks);
	if (ordered.length === 0) return [];
	// One daemon read per id (multi-id batching is poisoned — see above).
	// Blobs are ALSO consulted: a predecessor that already delivered has a
	// stamped blob, which wins over the daemon read.
	const outputs = new Map<number, string>();
	await Promise.all(ordered.map(async (id) => {
		const stamped = backend.blob(id)?.output;
		if (typeof stamped === "string" && stamped) { outputs.set(id, stamped); return; }
		// Best-effort per id: one transient daemon/log failure must not
		// abort an otherwise valid dispatch (OCR high). Missing context
		// renders as absent output, never a dispatch failure.
		try {
			const live = await backend.readLog(id);
			if (live) outputs.set(id, live);
		} catch {
			// Absent context only.
		}
	}));
	const blocks: string[] = [];
	for (const id of ordered) {
		const blob = backend.blob(id);
		if (blob?.sessionId !== sessionId) continue;
		// Dispatch-time collection runs before predecessors complete, so a
		// blob without a stamped result is non-terminal: skip it rather
		// than reporting success (the tail push covers it at completion).
		if (blob.result === undefined) continue;
		if (blob.result !== "success") continue;
		if (blob.onCompletion === "silent" && !blob.chainId) continue;
		const raw = outputs.get(id) ?? "";
		// Subagent ancestors log a Pi --mode json event stream: extract
		// the final assistant text (bounded) instead of embedding raw JSON.
		// Old blobs lack the marker and safely take the raw path.
		const shaped = raw && blob.subagentAgent ? (extractSubagentFinalOutput(raw) ?? raw) : raw;
		const tail = shaped ? boundedText(shaped.split("\n").slice(-maxLines).join("\n"), options.maxCharsPerBlock ?? CHAIN_BLOCK_MAX_CHARS, `task-${id} output`) : "";
		const after = (blob.chainAfter ?? []).length > 0
			? [`    <after>${(blob.chainAfter ?? []).map((dep) => `pueue:${dep}`).join(",")}</after>`]
			: [];
		blocks.push(
			`  <task-${id}>`,
			`    <status>${backend.escapeXml(blob.result)}</status>`,
			`    <command>${backend.escapeXml(blob.command ?? "")}</command>`,
			...(tail ? [`    <output>${backend.escapeXml(tail)}</output>`] : []),
			...(blob.completionInstruction ? [`    <completion-instruction>${backend.escapeXml(blob.completionInstruction)}</completion-instruction>`] : []),
			...after,
			`  </task-${id}>`,
		);
	}
	if (truncated) blocks.push(`  <truncated>ancestry exceeds ${maxTasks} tasks — see bg_task status per id</truncated>`);
	return blocks;
}


