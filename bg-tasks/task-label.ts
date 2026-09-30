// task-label.ts
//
// TaskLabel: the one owning module for the pueue label codec (Step 3, C1).
// Four modules share one stringly-typed label with no owner; every field
// rename ripples across the seam with no compiler help. This module owns
// the typed record plus encode/decode, so the format lives in exactly one
// place and every reader/writer crosses the same interface.
//
// Depth notes: callers learn encode/decode plus the TaskTag record and two
// thin conveniences (sessionLabel, taskMetadata) so every reader/writer
// crosses the same interface. Escaping rules (`;` → `,`, length caps), field prefixes, and the
// chain-id list grammar stay inside. Chain-first (plan.md Next §4) extends
// this record with `chainId` — the codec is where that decision lands, not
// in two dispatch paths.
//
// Stakes (r3): the proven ChainGraph walks `chain:` ancestry from labels at
// tail-delivery time, so every graph correctness property (topo order,
// fan-in dedup, 10-block cap) depends on this string. Higher stakes, same
// small interface.

import type { PueueTask } from "./task-state.ts";

// `hold` is decode-only legacy (U6 migration): old daemon labels and
// retained blobs still carry it, and decode preserves it so Delivery can
// stamp output + classify silent and the graph can still render ancestors.
// New dispatches can never emit it (parseCompletionMode rejects it).
export type CompletionMode = "silent" | "notify" | "follow-up" | "hold";

/** The modes a new dispatch can actually request: CompletionMode minus the
 * decode-only `hold`. `parseCompletionMode` throws on `hold`, so nothing that
 * passes through it can ever be one — typing its result as the wide union
 * only invited callers to widen and hand `hold` back to dispatch. */
export type DispatchWake = "silent" | "notify" | "follow-up";

export type TaskTag = {
	sessionId?: string;
	completion?: CompletionMode;
	subagentAgent?: string;
	subagentTaskPreview?: string;
	subagentModel?: string;
	subagentThinking?: string;
	completionInstruction?: string;
	chainAfter?: number[];
	// Chain-first (U1, plan Next §4): forward identifier + tail marker.
	// The identifier names the chain up front; only the tail wakes.
	chainId?: string;
	isTail?: boolean;
};

export const LABEL_PREFIX = "pi-session:";
const MAX_TEXT_FIELD = 300;
const MAX_MODEL_FIELD = 60;
const MAX_TASK_PREVIEW = 120;
// Chain identifiers: short, unguessable, label-safe (no `;`, no spaces).
const MAX_CHAIN_ID = 64;
const CHAIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidChainId(value: unknown): value is string {
	return typeof value === "string" && CHAIN_ID_PATTERN.test(value);
}

/** Mint a fresh chain identifier (single mint per chain — U2 calls this). */
export function mintChainId(): string {
	const bytes = new Uint8Array(9);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

function sanitize(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined;
	const clean = value.replace(/;/g, ",").slice(0, max);
	return clean || undefined;
}

function parseIds(raw: string | undefined): number[] | undefined {
	if (!raw) return undefined;
	const ids: number[] = [];
	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		// Today's grammar: Number("") === 0, so empty segments decode to 0
		// (preserved for compat — tightening it is a behavior change).
		if (trimmed === "") {
			ids.push(0);
			continue;
		}
		const n = Number(trimmed);
		if (Number.isSafeInteger(n) && n >= 0) ids.push(n);
	}
	return ids.length > 0 ? ids : undefined;
}

/** One writer: build the label string from a typed record. */
export function encode(tag: TaskTag): string | undefined {
	const parts: string[] = [];
	if (tag.sessionId) {
		parts.push(`${LABEL_PREFIX}${tag.sessionId};completion:${tag.completion ?? "follow-up"}`);
	} else if (tag.completion) {
		parts.push(`${LABEL_PREFIX};completion:${tag.completion}`);
	}
	if (tag.subagentAgent) parts.push(`subagent:${tag.subagentAgent}`);
	const preview = sanitize(tag.subagentTaskPreview, MAX_TASK_PREVIEW);
	if (preview) parts.push(`task:${preview}`);
	const model = sanitize(tag.subagentModel, MAX_MODEL_FIELD);
	if (model) parts.push(`model:${model}`);
	const thinking = sanitize(tag.subagentThinking, MAX_MODEL_FIELD);
	if (thinking) parts.push(`thinking:${thinking}`);
	const note = sanitize(tag.completionInstruction, MAX_TEXT_FIELD);
	if (note) parts.push(`note:${note}`);
	if (tag.chainAfter && tag.chainAfter.length > 0) parts.push(`chain:${tag.chainAfter.join(",")}`);
	let cleanChainId: string | undefined;
	if (typeof tag.chainId === "string" && tag.chainId) {
		// Overlong truncates (other fields cap the same way); malformed drops.
		const clean = tag.chainId.replace(/;/g, ",").slice(0, MAX_CHAIN_ID);
		if (isValidChainId(clean)) {
			cleanChainId = clean;
			parts.push(`chainid:${clean}`);
		}
	}
	if (tag.isTail === true && cleanChainId !== undefined) parts.push("tail:1");
	return parts.length > 0 ? parts.join(";") : undefined;
}

/** One reader: parse the label string into a typed record. Never throws —
 * malformed labels degrade to `{ onCompletion: "follow-up" }` (today's
 * behavior) so a corrupt label can't break delivery. */
export function decode(label: unknown): TaskTag {
	if (typeof label !== "string" || !label.startsWith(LABEL_PREFIX)) {
		return { completion: "follow-up" };
	}
	const [sessionId, ...metadata] = label.slice(LABEL_PREFIX.length).split(";");
	const find = (prefix: string): string | undefined => {
		const hit = metadata.find((value) => value.startsWith(prefix));
		return hit ? hit.slice(prefix.length) || undefined : undefined;
	};
	const completionRaw = find("completion:");
	// Legacy `hold` preserved (U6 migration) — Delivery maps it to
	// silent-with-output, the graph still renders it. Unknown values
	// degrade to follow-up (today's rule).
	const completion: CompletionMode =
		completionRaw === "silent" ||
				completionRaw === "notify" ||
				completionRaw === "follow-up" ||
				completionRaw === "hold"
				? completionRaw
				: "follow-up";
	const chainAfter = parseIds(find("chain:"));
	// Malformed identifier/marker degrades: the fields drop, the rest of the
	// label survives (same rule as malformed labels generally).
	const chainIdRaw = find("chainid:");
	const chainId = isValidChainId(chainIdRaw) ? chainIdRaw : undefined;
	const tailRaw = find("tail:");
	const isTail = tailRaw === "1" && chainId !== undefined ? true : undefined;
	return {
		sessionId: sessionId || undefined,
		completion,
		...(find("subagent:") ? { subagentAgent: find("subagent:") } : {}),
		...(find("task:") ? { subagentTaskPreview: find("task:") } : {}),
		...(find("model:") ? { subagentModel: find("model:") } : {}),
		...(find("thinking:") ? { subagentThinking: find("thinking:") } : {}),
		...(find("note:") ? { completionInstruction: find("note:") } : {}),
		...(chainAfter && chainAfter.length > 0 ? { chainAfter } : {}),
		...(chainId ? { chainId } : {}),
		...(isTail ? { isTail } : {}),
	};
}

/** One writer for the session half of the label: dispatch paths build the
 * full label from this base plus note:/chain: segments. Thin over encode so
 * the format lives in exactly one place (moved from pueue-adapter.ts, C3). */
export function sessionLabel(
	sessionId: string | undefined,
	onCompletion: CompletionMode = "follow-up",
): string | undefined {
	return encode({ sessionId, completion: onCompletion });
}

/** Typed reader for the fields hosts actually branch on. Thin over decode
 * so all 20+ call sites cross the codec interface (moved from
 * pueue-adapter.ts, C3); field names stay identical. */
export function taskMetadata(task: PueueTask): {
	sessionId?: string;
	onCompletion: CompletionMode;
	subagentAgent?: string;
	subagentTaskPreview?: string;
	subagentModel?: string;
	subagentThinking?: string;
	completionInstruction?: string;
	chainAfter?: number[];
	chainId?: string;
	isTail?: boolean;
} {
	const tag = decode(typeof task.label === "string" ? task.label : undefined);
	return {
		sessionId: tag.sessionId,
		onCompletion: tag.completion ?? "follow-up",
		...(tag.subagentAgent ? { subagentAgent: tag.subagentAgent } : {}),
		...(tag.subagentTaskPreview ? { subagentTaskPreview: tag.subagentTaskPreview } : {}),
		...(tag.subagentModel ? { subagentModel: tag.subagentModel } : {}),
		...(tag.subagentThinking ? { subagentThinking: tag.subagentThinking } : {}),
		...(tag.completionInstruction ? { completionInstruction: tag.completionInstruction } : {}),
		...(tag.chainAfter && tag.chainAfter.length > 0 ? { chainAfter: tag.chainAfter } : {}),
		...(tag.chainId ? { chainId: tag.chainId } : {}),
		...(tag.isTail ? { isTail: tag.isTail } : {}),
	};
}

/** Chain param parser (U2): `chain:"new"` mints a fresh id at dispatch;
 * `chain:"<id>"` joins that chain. Anything else is an actionable error. */
export function parseChainParam(value: string | undefined): { kind: "new" } | { kind: "id"; id: string } | null {
	if (value === undefined) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (/^new$/i.test(trimmed)) return { kind: "new" };
	if (isValidChainId(trimmed)) return { kind: "id", id: trimmed };
	throw new Error(`invalid chain "${trimmed}" — use chain:"new" to start a chain or chain:"<id>" to join it (letters, digits, _ and - only, max 64)`);
}

/** Wake-mode parser for tool params (defaults to follow-up).
 * U5-removed: `hold` is gone (use forward chains: chain:"new" + tail:true).
 * Decode still preserves old `hold` labels (U6 migration) but dispatch rejects it. */
export function parseCompletionMode(value: unknown): DispatchWake {
	if (value === undefined) return "follow-up";
	if (value === "hold") throw new Error('onCompletion "hold" was removed — use forward chains: chain:"new" on the first link and chain:"<id>" + tail:true on the tail; non-tail links are forced silent by construction');
	if (value === "silent" || value === "notify" || value === "follow-up") return value;
	throw new Error('onCompletion must be "silent", "notify", or "follow-up".');
}

// Queue priority (Tier 1, plan.md): valid range 0-100, pueue default 0.
// Shared by index.ts (bg_task start) and subagent.ts (subagent dispatch) —
// same pattern as parseAfterIds: one parser, both dispatch paths import it.
export function parsePriority(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
	if (value < 0 || value > 100) return undefined;
	return value;
}

/** CLI args for `pueue add --priority`: empty when no valid priority. */
export function priorityArgs(priority: number | undefined): string[] {
	return priority === undefined ? [] : ["--priority", String(priority)];
}

// One-shot delay (plan.md Next §6, Approach B): pueue date-expression
// passthrough (`3h`, `10 seconds`, `2026-04-01T18:30:00`, ...). The daemon
// validates — garbage fails `pueue add` loudly, same as a bad command.
// Empty/whitespace-only means no delay. Same parseX/delayArgs pair pattern
// as parsePriority/priorityArgs: one parser, both dispatch paths import it.
export function parseDelay(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().replace(/;/g, ",");
	return trimmed ? trimmed : undefined;
}

/** CLI args for `pueue add --delay`: empty when no delay. */
export function delayArgs(delay: string | undefined): string[] {
	return delay === undefined ? [] : ["--delay", delay];
}

// Thin `--after` passthrough (idea 1): comma/space-separated pueue:<n> ids.
// No ordering logic here — pueue gates the task on all deps succeeding.
// Lives with the codec (chain grammar is label grammar); shared by
// subagent.ts and index.ts (same chain semantics for both tools).
export function parseAfterIds(value: string | undefined): number[] {
	if (!value) return [];
	const ids: number[] = [];
	for (const part of value.split(/[\s,]+/)) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const numeric = trimmed.startsWith("pueue:") ? trimmed.slice("pueue:".length) : trimmed;
		if (!/^\d+$/.test(numeric)) throw new Error(`invalid after id "${trimmed}" — use pueue:<n> ids (e.g. after:"pueue:72, pueue:73")`);
		ids.push(Number(numeric));
	}
	return ids;
}
