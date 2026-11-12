// dispatch-entry.ts
//
// One shared note-dispatch entry shape (fallow dupes: the C2/C3 seam
// created three copies of this ~15-field type in host-shims.ts,
// task-backend.ts ×2, and task-dispatch.ts). Single source of truth;
// all four sites import this. Field semantics live in delivery.ts
// (PendingEntry); this is the dispatch-time write subset.

import type { CompletionMode } from "./task-label.ts";

/** Dispatch-time blob write: group, wake, command preview, ancestry,
// chain identity, instruction, agent marker, delay. `queuedAt` stamps
// the dispatch moment (vanish-grace clock); the rest rides the blob
// for the tail walk + reload without daemon reads. */
export type NoteDispatchEntry = {
	group?: string;
	onCompletion?: CompletionMode;
	command?: string;
	queuedAt: number;
	chainAfter?: number[];
	chainId?: string;
	isTail?: boolean;
	completionInstruction?: string;
	subagentAgent?: string;
	delay?: string;
	// Per-run control-inbox path (#98): minted by the parent at dispatch and
	// injected into the child as PI_AGENT_INBOX. Persisted on the blob so a
	// later steer/queue action reads the path instead of re-deriving it.
	controlInbox?: string;
};
