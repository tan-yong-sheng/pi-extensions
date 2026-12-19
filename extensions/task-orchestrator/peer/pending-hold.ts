// pending-hold.ts
//
// Why a pending inbound row is waiting, and how long it survives.
//
// A row waits in the queue for one of three reasons, and each reason has
// its own lifetime:
//
//   - "held": the receiver is latched after an observed cancellation. The
//     latch clears when the user resumes inbound or the next run starts,
//     which can be hours away.
//   - "busy": the receiver is mid-turn. The turn ends and the row lands at
//     the turn boundary; a turn can run a long time.
//   - neither: the receiver could not take the row right now, so it waits
//     the short queue TTL.
//
// The latched and busy rows outlive the plain queue TTL because the sender
// already holds a "queued" receipt for them: the message is not lost, it
// waits.
//
// The persisted row carries one `hold` field. A row written before the
// busy hold existed carries `held: true` and no `hold`, so the latch still
// owns it.

import { BUSY_HOLD_TTL_MS, LATCH_HOLD_TTL_MS, QUEUE_TTL_MS } from "./protocol.ts";

/** Why a pending row waits. */
export type PendingHold = "held" | "busy";

/** How long a pending row survives, by the reason it waits. */
export function holdTtl(kind: PendingHold | undefined): number {
	if (kind === "held") return LATCH_HOLD_TTL_MS;
	if (kind === "busy") return BUSY_HOLD_TTL_MS;
	return QUEUE_TTL_MS;
}

/** The reason a persisted row waits, or undefined for a plain queued row.
 * `held` is the legacy field of a row written before the busy hold
 * existed; `hold` wins over it. An unrecognized `hold` value (a corrupt or
 * forward-version file) reads as no hold, so the row gets the plain queue
 * TTL instead of a long one. */
export function holdKind(row: { hold?: unknown; held?: unknown }): PendingHold | undefined {
	// `hold` is the discriminator and wins over the legacy `held` flag.
	// The inbox's `busy` flag is view-only and is never persisted, so it is
	// deliberately not read here.
	if (row.hold === "held" || row.hold === "busy") return row.hold;
	if (row.held === true) return "held";
	return undefined;
}

/** The persisted form of a row's hold: one field, or none for a plain row. */
export function holdField(kind: PendingHold | undefined): { hold?: PendingHold } {
	return kind ? { hold: kind } : {};
}

/** The inbox form of a row's hold: one flag per reason, so a viewer can
 * say which wait the row is in. */
export function holdFlags(row: { hold?: unknown; held?: unknown }): {
	held: boolean;
	busy: boolean;
} {
	const kind = holdKind(row);
	return { held: kind === "held", busy: kind === "busy" };
}
