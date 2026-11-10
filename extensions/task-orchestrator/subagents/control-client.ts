// control-client.ts — the parent half of the steer protocol (#99).
//
// The child runner drains its control inbox's steer lane and reports each
// outcome on stderr as a STEER_LOG_MARKER line (see control-inbox.ts for
// the shared wire format). This module is the parent side of that
// exchange, kept SDK-free and pueue-free so it is unit-testable: callers
// inject `readLog` (the daemon log read) and `sleep`, and learn
// steerTask(target) → a report they can hand straight to the tool result.
//
// Seam: callers learn steerTask + parseSteerLogLine + the report types.
// Everything else — refusal ordering, the outcome poll, the deadline —
// stays inside.

import { existsSync } from "node:fs";
import { controlInboxClosed, STEER_LOG_MARKER, submitControlRequest } from "./control-inbox.ts";

export { STEER_LOG_MARKER };

/** What the parent knows about the task it is asked to steer. index.ts
 * assembles this from the daemon task + delivery blob; nothing here
 * reaches into pi or pueue. */
export type SteerTarget = {
	/** Daemon numeric id — used in refusal text and log reads. */
	numericId: number;
	/** Daemon state word ("running", "queued", "stashed", "done", ...). */
	state: string;
	/** Set only for subagent dispatches — a plain shell task has no model
	 * turn to steer and is refused before any inbox work. */
	subagentAgent?: string;
	/** Per-run inbox path recorded at dispatch (#98); absent on shell
	 * tasks and pre-#98 blobs. */
	controlInbox?: string;
	/** The correction text, verbatim. */
	message: string;
};

export type ControlClientDeps = {
	/** Read the task's daemon log as text (stdout+stderr merged by the
	 * PTY wrapper). Called once per poll; should be cheap — the caller
	 * bounds it with --lines. */
	readLog: (numericId: number) => Promise<string>;
	/** Injectable delay so tests do not wait on real time. */
	sleep: (ms: number) => Promise<void>;
	/** How long to wait for the child's outcome line before reporting
	 * "pending". Default 30s — long enough for a watch tick plus a
	 * `pueue log` round trip, short enough that a wedged child does not
	 * hang the tool call. */
	deadlineMs?: number;
	/** Poll interval while waiting. Default 1s. */
	pollMs?: number;
};

export type SteerReport =
	| { ok: true; outcome: "queued" | "handled" | "pending"; requestId: string }
	| { ok: false; reason: string };

const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_POLL_MS = 1_000;

/** Parse one STEER_LOG_MARKER line for `requestId` out of a whole log.
 * Returns the disposition ("queued"/"handled") or a session refusal with
 * its reason; undefined when the log has no line for this request yet.
 * Matching is exact on the id field so `req-1` never matches `req-10`. */
export function parseSteerLogLine(
	log: string,
	requestId: string,
): { kind: "disposition"; value: string } | { kind: "refused"; reason: string } | undefined {
	for (const line of log.split("\n")) {
		if (!line.includes(STEER_LOG_MARKER)) continue;
		const rest = line.slice(line.indexOf(STEER_LOG_MARKER) + STEER_LOG_MARKER.length).trim();
		// Format: "steer <id> <outcome...>"
		const parts = rest.split(/\s+/);
		if (parts[0] !== "steer" || parts[1] !== requestId) continue;
		const tail = parts.slice(2).join(" ");
		if (tail.startsWith("disposition=")) {
			const eq = tail.indexOf("::");
			const value = (eq === -1 ? tail.slice("disposition=".length) : tail.slice("disposition=".length, eq)).trim();
			return { kind: "disposition", value };
		}
		if (tail.startsWith("refused:")) {
			return { kind: "refused", reason: tail.slice("refused:".length).trim() };
		}
	}
	return undefined;
}

/** Deliver a steer request to a running subagent's control inbox and
 * report what happened. Refusals are distinguished by cause — finished
 * task, non-subagent, missing/closed inbox — because "cannot steer" has
 * several different fixes. A successful submit is only reported
 * queued/handled once the child's own log line confirms it; if the
 * deadline passes first the outcome is "pending" (the request IS in the
 * inbox and will be applied — we just could not observe the receipt in
 * time), never a guessed success. */
export async function steerTask(deps: ControlClientDeps, target: SteerTarget): Promise<SteerReport> {
	const message = target.message.trim();
	if (message === "") return { ok: false, reason: "steer message is empty" };

	if (target.state === "done") {
		return {
			ok: false,
			reason: `pueue:${target.numericId} is no longer running (state: done) — there is no live turn to steer. Dispatch a new task instead.`,
		};
	}
	if (target.subagentAgent === undefined) {
		return {
			ok: false,
			reason: `pueue:${target.numericId} is a shell task, not a subagent — it has no model turn to steer.`,
		};
	}
	if (target.controlInbox === undefined) {
		return {
			ok: false,
			reason: `pueue:${target.numericId} has no recorded control inbox (dispatched before the control channel or the record was lost) — it cannot be steered.`,
		};
	}
	if (!existsSync(target.controlInbox)) {
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is missing: ${target.controlInbox}` };
	}
	if (controlInboxClosed(target.controlInbox)) {
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is closed — the runner already exited.` };
	}

	let submitted: ReturnType<typeof submitControlRequest>;
	try {
		submitted = submitControlRequest(target.controlInbox, {
			kind: "steer",
			message,
		});
	} catch (error) {
		// ensureOwnedDir throws on a swapped-in symlink or foreign-owned
		// inbox — a refusal with the reason, not a tool-level crash.
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is unusable: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!submitted.ok) {
		return { ok: false, reason: `steer request refused by the inbox: ${submitted.reason}` };
	}
	const requestId = submitted.request.id;

	const deadlineMs = deps.deadlineMs ?? DEFAULT_DEADLINE_MS;
	const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		const parsed = parseSteerLogLine(await deps.readLog(target.numericId), requestId);
		if (parsed !== undefined) {
			if (parsed.kind === "refused") {
				return { ok: false, reason: `the runner refused the steer: ${parsed.reason}` };
			}
			if (parsed.value === "queued" || parsed.value === "handled") {
				return { ok: true, outcome: parsed.value, requestId };
			}
			// An unrecognized disposition is not a confirmation — keep
			// polling until the deadline rather than misreport it.
		}
		if (Date.now() >= deadline) {
			return { ok: true, outcome: "pending", requestId };
		}
		await deps.sleep(pollMs);
	}
}

