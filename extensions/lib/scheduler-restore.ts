// extensions/lib/scheduler-restore.ts — the session entry that lets a reload re-arm pending work
//
// Split from scheduler.ts: this module owns the durable half of the
// scheduler — the custom entry written with `pi.appendEntry` and the pure
// restore logic that reads it back. No timers and no SDK types: `EntryLike`
// keeps the restore logic testable without a session.

/** Session entry type carrying the pending wakeup or loop. Not model-visible. */
export const WAKEUP_ENTRY = "scheduler-wakeup";

/**
 * What a scheduler entry holds. Delivering a one-shot wakeup needs no
 * tombstone: once `fireAt` is in the past the entry restores nothing.
 */
export type WakeupEntry =
  | { cleared: true }
  | { prompt: string; fireAt: number }
  | { prompt: string; loopSeconds: number };

/** The subset of a session entry this module reads, so the restore logic stays SDK-free. */
export interface EntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

/** The most recent scheduler entry, or undefined when none was ever written. */
export function lastWakeupEntry(entries: readonly EntryLike[]): WakeupEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "custom" || entry.customType !== WAKEUP_ENTRY) continue;
    return entry.data as WakeupEntry | undefined;
  }
  return undefined;
}

export type RestorePlan =
  | { kind: "none" }
  | { kind: "wakeup"; prompt: string; delayMs: number }
  | { kind: "loop"; prompt: string; seconds: number };

/**
 * What a reload/resume should re-arm. A wakeup already at or past its deadline
 * returns `none`: either it fired before the reload or the process was down
 * when it came due, and re-firing an overdue prompt is worse than dropping it.
 */
export function restorePlan(entry: WakeupEntry | undefined, now: number): RestorePlan {
  if (entry === undefined || "cleared" in entry) return { kind: "none" };
  if ("loopSeconds" in entry) return { kind: "loop", prompt: entry.prompt, seconds: entry.loopSeconds };
  if (entry.fireAt <= now) return { kind: "none" };
  return { kind: "wakeup", prompt: entry.prompt, delayMs: entry.fireAt - now };
}
