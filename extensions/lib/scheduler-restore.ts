// extensions/lib/scheduler-restore.ts — the durable half of the scheduler
//
// Split from scheduler.ts: this module owns the session entry that lets a
// reload re-arm pending work, and the pure logic that reads it back. No
// timers and no SDK types: `EntryLike` keeps the restore logic testable
// without a session.
//
// The entry holds the WHOLE armed set, not one slot. A wakeup and a loop can
// be armed at the same time, and a reload has to bring both back — writing
// one slot per change meant the last write won and the other was lost. An
// entry written with nothing armed is what stops a loop from resurrecting
// after `/loop stop`.
//
// The entry TYPE string stays "scheduler-wakeup": it is what older sessions
// already have on disk, and reading them is what keeps a reload working.
// Older entries (a single wakeup or a single loop) are still read, so a
// session recorded by an older build still restores.

import { MAX_LOOP_S } from "./scheduler-loop.ts";

/** Session entry type carrying the armed set. Not model-visible. */
export const WAKEUP_ENTRY = "scheduler-wakeup";

/** A one-shot wakeup waiting to be delivered. */
export interface ArmedWakeup {
	prompt: string;
	/** Epoch ms the wakeup comes due. */
	fireAt: number;
	/** The wakeup is already due and waits for the session to go idle. */
	pending?: boolean;
}

/** A fixed-interval loop. */
export interface ArmedLoop {
	prompt: string;
	loopSeconds: number;
}

/** A self-paced loop: the model decides when to come back. */
export interface ArmedSelfPaced {
	prompt: string;
}

/** The pending work a session entry records. */
export interface ArmedSet {
	wakeup?: ArmedWakeup;
	loop?: ArmedLoop;
	selfPaced?: ArmedSelfPaced;
}

/**
 * What a scheduler entry holds. `version: 2` is the armed set; the two
 * single-slot shapes are what earlier versions wrote and are still read.
 */
export type SchedulerEntry =
	| { cleared: true }
	| { version: 2; wakeup?: ArmedWakeup; loop?: ArmedLoop; selfPaced?: ArmedSelfPaced }
	| { prompt: string; fireAt: number }
	| { prompt: string; loopSeconds: number };

/** The subset of a session entry this module reads, so the restore logic stays SDK-free. */
export interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

/** The most recent scheduler entry, or undefined when none was ever written. */
export function lastWakeupEntry(entries: readonly EntryLike[]): SchedulerEntry | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== WAKEUP_ENTRY) continue;
		return entry.data as SchedulerEntry | undefined;
	}
	return undefined;
}

/** The armed set as it is written to the session file. */
export function schedulerEntry(armed: ArmedSet): SchedulerEntry {
	return { version: 2, wakeup: armed.wakeup, loop: armed.loop, selfPaced: armed.selfPaced };
}

/** A well-formed wakeup, or undefined when the entry's shape is untrusted. */
function validWakeup(value: unknown): ArmedWakeup | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { prompt, fireAt, pending } = value as Partial<ArmedWakeup>;
	if (typeof prompt !== "string" || typeof fireAt !== "number" || !Number.isFinite(fireAt)) return undefined;
	return { prompt, fireAt, pending: pending === true };
}

/** A well-formed loop, or undefined when the entry's shape is untrusted. */
function validLoop(value: unknown): ArmedLoop | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { prompt, loopSeconds } = value as Partial<ArmedLoop>;
	// loopSeconds must also stay within the range parseLoop accepts: a
	// persisted value above MAX_LOOP_S cannot have come from this code, and
	// Node clamps an oversized setInterval to 1ms — a hot loop on restore.
	if (typeof prompt !== "string" || typeof loopSeconds !== "number" || !Number.isFinite(loopSeconds) || loopSeconds <= 0 || loopSeconds > MAX_LOOP_S) return undefined;
	return { prompt, loopSeconds };
}

/** A well-formed self-paced marker, or undefined when the entry's shape is untrusted. */
function validSelfPaced(value: unknown): ArmedSelfPaced | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { prompt } = value as Partial<ArmedSelfPaced>;
	if (typeof prompt !== "string") return undefined;
	return { prompt };
}

/** The armed set an entry records, ignoring shapes this version does not know. */
function armedSet(entry: SchedulerEntry | undefined): ArmedSet {
	// Persisted data is untrusted: a null or primitive entry must not reach
	// the `in` checks below.
	if (typeof entry !== "object" || entry === null) return {};
	if ("cleared" in entry) return {};
	if ("version" in entry) {
		const { wakeup, loop, selfPaced } = entry;
		return {
			wakeup: validWakeup(wakeup),
			loop: validLoop(loop),
			selfPaced: validSelfPaced(selfPaced),
		};
	}
	if ("fireAt" in entry) {
		const wakeup = validWakeup({ prompt: entry.prompt, fireAt: entry.fireAt });
		return wakeup === undefined ? {} : { wakeup };
	}
	if ("loopSeconds" in entry) {
		const loop = validLoop({ prompt: entry.prompt, loopSeconds: entry.loopSeconds });
		return loop === undefined ? {} : { loop };
	}
	return {};
}

/** What a reload or resume should re-arm. */
export type RestorePlan =
	| { kind: "wakeup"; prompt: string; delayMs: number }
	| { kind: "loop"; prompt: string; seconds: number }
	| { kind: "self-paced"; prompt: string };

/**
 * What a reload/resume should re-arm, in the order it should be armed.
 *
 * A wakeup that is already due is dropped: either it fired before the
 * reload or the process was down when it came due, and re-firing an overdue
 * prompt is worse than dropping it. A wakeup recorded as `pending` is the
 * exception — it was due but had not been delivered when the session was
 * reloaded, so it is re-armed to fire as soon as the session goes idle.
 */
export function restorePlans(entry: SchedulerEntry | undefined, now: number): RestorePlan[] {
	const armed = armedSet(entry);
	const plans: RestorePlan[] = [];
	const wakeup = armed.wakeup;
	if (wakeup !== undefined) {
		if (wakeup.pending === true) {
			plans.push({ kind: "wakeup", prompt: wakeup.prompt, delayMs: 0 });
		} else if (wakeup.fireAt > now) {
			plans.push({ kind: "wakeup", prompt: wakeup.prompt, delayMs: wakeup.fireAt - now });
		}
	}
	if (armed.loop !== undefined) {
		plans.push({ kind: "loop", prompt: armed.loop.prompt, seconds: armed.loop.loopSeconds });
	}
	if (armed.selfPaced !== undefined) {
		plans.push({ kind: "self-paced", prompt: armed.selfPaced.prompt });
	}
	return plans;
}
