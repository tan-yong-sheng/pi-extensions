// control-client.ts — the parent half of the control protocol (#99 steer,
// #100 follow-up).
//
// The child runner drains its control inbox lanes and reports each outcome
// on stderr as a marker line (see control-inbox.ts for the shared wire
// formats — one per lane, so a poll for one lane can never be satisfied by
// a line the other lane wrote). This module is the parent side of that
// exchange, kept SDK-free and pueue-free so it is unit-testable: callers
// inject `readLog` (the daemon log read) and `sleep`, and learn
// steerTask/followUpTask(target) → a report they can hand straight to the
// tool result.
//
// Seam: callers learn steerTask, followUpTask, parseSteerLogLine,
// parseFollowUpLogLine, controlInboxStatus, cancelControlInbox and the
// report types. Everything else — refusal ordering, the outcome poll, the
// deadline — stays inside.

import { existsSync } from "node:fs";
import {
	closeControlInbox,
	controlInboxClosed,
	CONTROL_LANES,
	FOLLOW_UP_LOG_MARKER,
	listControlInbox,
	STEER_LOG_MARKER,
	submitControlRequest,
	type ControlKind,
} from "./control-inbox.ts";
import { readRunIdentity, type RunIdentity, type RunIdentityCause } from "./run-identity.ts";
import { isActiveState } from "../model/task-state.ts";

export { FOLLOW_UP_LOG_MARKER, STEER_LOG_MARKER };

/** What the parent knows about the task it is asked to steer or queue a
 * follow-up on. index.ts assembles this from the daemon task + delivery
 * blob; nothing here reaches into pi or pueue. */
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
	/** The message text, verbatim. */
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
	 * "pending". Default 10s — long enough for a watch tick plus a
	 * `pueue log` round trip, short enough that a wedged child does not
	 * hang the tool call. */
	deadlineMs?: number;
	/** Poll interval while waiting. Default 1s. */
	pollMs?: number;
};

export type ControlReport =
	| { ok: true; outcome: "queued" | "handled" | "pending"; requestId: string }
	| { ok: false; reason: string };

/** Back-compatible name for the steer lane's report. */
export type SteerReport = ControlReport;
/** The follow-up lane's report — same shape, different lane. */
export type FollowUpReport = ControlReport;

/** What the parent knows about a task's control inbox for the status and
 * cancel actions (#101) — the SteerTarget fields those paths need, minus
 * the message text they never send. index.ts assembles this from the
 * daemon task + delivery blob. */
export type ControlInboxTarget = {
	/** Daemon numeric id — used in report text. */
	numericId: number;
	/** Set only for subagent dispatches — a plain shell task has no inbox. */
	subagentAgent?: string;
	/** Per-run inbox path recorded at dispatch (#98); absent on shell
	 * tasks, flag-off dispatches and pre-#98 blobs. */
	controlInbox?: string;
};

export type ControlInboxStatus =
	| {
			ok: true;
			inbox: string;
			exists: boolean;
			closed: boolean;
			pendingSteer: number;
			pendingFollowUp: number;
			rejected: number;
	  }
	| { ok: false; reason: string };

export type ControlInboxCancel =
	| { ok: true; inbox: string; alreadyClosed: boolean }
	| { ok: false; reason: string };

/** The causes a control action can be refused for. Each has a different
 * fix, so they are distinguished rather than merged into one "cannot
 * act" — a caller who cannot tell them apart cannot act on the
 * refusal. */
type ControlRefusalCause = "not-a-subagent" | "no-inbox-recorded";

/** Shared refusal wording. One definition because the same cause must
 * read the same way on every surface: two texts for one cause force the
 * caller to guess whether they mean the same thing. Each surface appends
 * its own clause for what it was trying to do. */
const REFUSAL_TEXT: Record<ControlRefusalCause, (numericId: number) => string> = {
	"not-a-subagent": (id) => `pueue:${id} is a shell task, not a subagent`,
	"no-inbox-recorded": (id) =>
		`pueue:${id} has no recorded control inbox — it was dispatched before the control channel existed, the record was lost, or the task has already finished and its delivery record was purged.`,
};

/** Resolve the inbox a control action should act on, or the cause it
 * cannot.
 *
 * One place, because every control surface (the status report, the
 * cancel, and the delivery) has to answer the same two questions first:
 * is this task a subagent, and does it have a recorded inbox? Deciding
 * them per surface is how the three copies drifted apart. */
function resolveControlInbox(
	target: ControlInboxTarget,
): { ok: true; inbox: string } | { ok: false; cause: ControlRefusalCause } {
	if (target.subagentAgent === undefined) return { ok: false, cause: "not-a-subagent" };
	if (target.controlInbox === undefined) return { ok: false, cause: "no-inbox-recorded" };
	return { ok: true, inbox: target.controlInbox };
}

/** Read-only inbox report (#101): pending request counts per lane, whether
 * the inbox directory exists, and whether it is closed. Uses
 * listControlInbox — it claims nothing, so a later consume still yields
 * every pending request. A non-subagent or an unrecorded inbox is
 * reported as a fact (ok:false + reason), not thrown. */
export function controlInboxStatus(target: ControlInboxTarget): ControlInboxStatus {
	const resolved = resolveControlInbox(target);
	if (!resolved.ok) {
		if (resolved.cause === "not-a-subagent") {
			return { ok: false, reason: `${REFUSAL_TEXT[resolved.cause](target.numericId)} — it has no control inbox.` };
		}
		return { ok: false, reason: REFUSAL_TEXT[resolved.cause](target.numericId) };
	}
	const inbox = resolved.inbox;
	const exists = existsSync(inbox);
	const listed = listControlInbox(inbox);
	return {
		ok: true,
		inbox,
		exists,
		closed: controlInboxClosed(inbox),
		pendingSteer: listed.requests.filter((r) => r.kind === "steer").length,
		pendingFollowUp: listed.requests.filter((r) => r.kind === "follow-up").length,
		rejected: listed.rejected.length,
	};
}

/** Close a subagent's control inbox (#101): every subsequent
 * submitControlRequest is refused with "inbox is closed". Distinct from
 * kill — this stops new INPUT, not the process; requests already accepted
 * still drain through consumeControlInbox and are not retracted. A missing
 * inbox directory is reported rather than created. */
export function cancelControlInbox(target: ControlInboxTarget): ControlInboxCancel {
	const resolved = resolveControlInbox(target);
	if (!resolved.ok) {
		if (resolved.cause === "not-a-subagent") {
			return { ok: false, reason: `${REFUSAL_TEXT[resolved.cause](target.numericId)} — it has no control inbox to cancel.` };
		}
		return { ok: false, reason: REFUSAL_TEXT[resolved.cause](target.numericId) };
	}
	const inbox = resolved.inbox;
	if (!existsSync(inbox)) {
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is missing: ${inbox}` };
	}
	const alreadyClosed = controlInboxClosed(inbox);
	if (!alreadyClosed) {
		try {
			closeControlInbox(inbox);
		} catch (error) {
			return {
				ok: false,
				reason: `control inbox for pueue:${target.numericId} could not be closed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	return { ok: true, inbox, alreadyClosed };
}

/** What the parent can say about a run's published peer identity (#219).
 *
 * The causes map one-to-one onto the reader's own, so the parent can
 * tell "ask again in a moment" apart from "this run will never publish
 * one" — the two need different next steps. */
export type RunPeerIdentity =
	| { ok: true; inbox: string; identity: RunIdentity }
	| { ok: false; cause: RunIdentityCause | ControlRefusalCause; reason: string };

/** Read the peer identity a subagent run published into its control
 * inbox (#219), or the reason there is none.
 *
 * This is the parent half of the identity channel: the child published
 * through publishRunIdentity, and this turns the parent's own Pueue id
 * into the peer identity it needs in order to address that child as a
 * peer. A shell task, a run with no recorded inbox, an inbox that never
 * received an identity, a closed inbox and a malformed file are all
 * reported with their own cause rather than collapsed into one "no
 * identity". */
export function runPeerIdentity(target: ControlInboxTarget): RunPeerIdentity {
	const resolved = resolveControlInbox(target);
	if (!resolved.ok) {
		if (resolved.cause === "not-a-subagent") {
			return { ok: false, cause: resolved.cause, reason: `${REFUSAL_TEXT[resolved.cause](target.numericId)} — it has no control inbox, so it cannot publish a peer identity.` };
		}
		return { ok: false, cause: resolved.cause, reason: REFUSAL_TEXT[resolved.cause](target.numericId) };
	}
	const inbox = resolved.inbox;
	const read = readRunIdentity(inbox);
	if (!read.ok) {
		return {
			ok: false,
			cause: read.cause,
			reason: `pueue:${target.numericId} peer identity unavailable (${read.cause}): ${read.reason}`,
		};
	}
	return { ok: true, inbox, identity: read.identity };
}

/** How long the client waits for the child's outcome line before
 * reporting "pending". The watch ticks every 250ms, so a healthy child
 * reports well inside this; past it the request is still queued and
 * "pending" is the honest answer.
 *
 * One definition: the client module owns the deadline, so the tool
 * action and the client can never disagree about how long a steer
 * waits before it is reported as "pending". */
export const CONTROL_DEADLINE_MS = 10_000;

const DEFAULT_POLL_MS = 1_000;

/** One marker line carries `<marker> <lane-word> <id> <outcome>`; the lane
 * word ("steer" / "follow-up") and the marker are both lane-specific, so a
 * steer line can never satisfy a follow-up poll. */
function parseControlLogLine(
	log: string,
	requestId: string,
	marker: string,
	laneWord: string,
): { kind: "disposition"; value: string } | { kind: "refused"; reason: string } | undefined {
	for (const line of log.split("\n")) {
		if (!line.includes(marker)) continue;
		const rest = line.slice(line.indexOf(marker) + marker.length).trim();
		// Format: "<lane-word> <id> <outcome...>"
		const parts = rest.split(/\s+/);
		if (parts[0] !== laneWord || parts[1] !== requestId) continue;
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

/** Parse one STEER_LOG_MARKER line for `requestId` out of a whole log.
 * Returns the disposition ("queued"/"handled") or a session refusal with
 * its reason; undefined when the log has no line for this request yet.
 * Matching is exact on the id field so `req-1` never matches `req-10`. */
export function parseSteerLogLine(
	log: string,
	requestId: string,
): { kind: "disposition"; value: string } | { kind: "refused"; reason: string } | undefined {
	return parseControlLogLine(log, requestId, CONTROL_LANES.steer.marker, CONTROL_LANES.steer.laneWord);
}

/** The follow-up lane's parse helper — same contract as
 * parseSteerLogLine against FOLLOW_UP_LOG_MARKER lines. */
export function parseFollowUpLogLine(
	log: string,
	requestId: string,
): { kind: "disposition"; value: string } | { kind: "refused"; reason: string } | undefined {
	return parseControlLogLine(log, requestId, CONTROL_LANES["follow-up"].marker, CONTROL_LANES["follow-up"].laneWord);
}

/** The lane's protocol identity, plus the words this module uses when it
 * refuses an action on it. The phrases live with the lane so a lane's
 * wording cannot drift from its marker.
 *
 * The protocol facts (kind, marker, lane word) come from the protocol
 * module, which owns them: this module adds only the wording. */
type Lane = {
	kind: ControlKind;
	marker: string;
	laneWord: string;
	/** The noun for the request itself ("steer", "follow-up"). */
	noun: string;
	/** How the request reaches the child ("to steer", "for a follow-up"). */
	verb: string;
	/** How the request is described in a refusal ("steered", "sent a
	 * follow-up"). */
	pastParticiple: string;
	/** What the request would do if the task were live. */
	purpose: string;
};

const LANE = {
	steer: {
		...CONTROL_LANES.steer,
		noun: "steer",
		verb: "to steer",
		pastParticiple: "steered",
		purpose: "there is no live turn to steer",
	},
	"follow-up": {
		...CONTROL_LANES["follow-up"],
		noun: "follow-up",
		verb: "for a follow-up",
		pastParticiple: "sent a follow-up",
		purpose: "there is no live turn to queue a follow-up on",
	},
} as const satisfies Record<string, Lane>;

/** Deliver a control-inbox request (steer or follow-up) to a subagent and
 * report what happened. Refusals are distinguished by cause — finished
 * task, non-subagent, missing/closed inbox — because "cannot deliver"
 * has several different fixes. A successful submit is only reported
 * queued/handled once the child's own marker line for THIS lane confirms
 * it; if the deadline passes first the outcome is "pending" (the request
 * IS in the inbox and will be applied — we just could not observe the
 * receipt in time), never a guessed success. */
async function deliverControlRequest(
	deps: ControlClientDeps,
	target: SteerTarget,
	lane: (typeof LANE)[keyof typeof LANE],
): Promise<ControlReport> {
	// The message is delivered verbatim: SteerTarget.message is documented
	// as verbatim, and the inbox protocol preserves the body. Only the
	// emptiness CHECK looks at the trimmed form — trimming the delivered
	// text would silently change an instruction that starts or ends with
	// whitespace the user meant.
	const message = target.message;
	if (message.trim() === "") return { ok: false, reason: `${lane.noun} message is empty` };

	if (!isActiveState(target.state)) {
		return {
			ok: false,
			reason: `pueue:${target.numericId} has finished (state: ${target.state}) — ${lane.purpose}. Dispatch a new task instead.`,
		};
	}
	const resolved = resolveControlInbox(target);
	if (!resolved.ok) {
		if (resolved.cause === "not-a-subagent") {
			return {
				ok: false,
				reason: `${REFUSAL_TEXT[resolved.cause](target.numericId)} — it has no model turn ${lane.verb}.`,
			};
		}
		return {
			ok: false,
			reason: `${REFUSAL_TEXT[resolved.cause](target.numericId)} — it cannot be ${lane.pastParticiple}.`,
		};
	}
	const inbox = resolved.inbox;
	if (!existsSync(inbox)) {
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is missing: ${inbox}` };
	}
	if (controlInboxClosed(inbox)) {
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is closed — the runner already exited.` };
	}

	let submitted: ReturnType<typeof submitControlRequest>;
	try {
		submitted = submitControlRequest(inbox, {
			kind: lane.kind,
			message,
		});
	} catch (error) {
		// ensureOwnedDir throws on a swapped-in symlink or foreign-owned
		// inbox — a refusal with the reason, not a tool-level crash.
		return { ok: false, reason: `control inbox for pueue:${target.numericId} is unusable: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!submitted.ok) {
		return { ok: false, reason: `${lane.noun} request refused by the inbox: ${submitted.reason}` };
	}
	const requestId = submitted.request.id;

	const deadlineMs = deps.deadlineMs ?? CONTROL_DEADLINE_MS;
	const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
	const deadline = Date.now() + deadlineMs;
	for (;;) {
		// C3: a throwing readLog dep (e.g. runPueue timeout / binary-missing)
		// must not escape AFTER submitControlRequest has already committed the
		// request — the caller would retry with a fresh id (the duplicate guard
		// misses it) and one user action becomes two applied instructions.
		// Degrade to "" (no outcome line yet); the loop keeps polling until the
		// deadline and reports "pending".
		let logText: string;
		try {
			logText = await deps.readLog(target.numericId);
		} catch {
			logText = "";
		}
		const parsed = parseControlLogLine(logText, requestId, lane.marker, lane.laneWord);
		if (parsed !== undefined) {
			if (parsed.kind === "refused") {
				return { ok: false, reason: `the runner refused the ${lane.noun}: ${parsed.reason}` };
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

/** Deliver a steer request to a running subagent's control inbox and
 * report what happened (#99). */
export async function steerTask(deps: ControlClientDeps, target: SteerTarget): Promise<SteerReport> {
	return deliverControlRequest(deps, target, LANE.steer);
}

/** Queue a follow-up on a subagent's control inbox (#100). The child
 * applies it with session.followUp when the run ends; against a task that
 * already finished the inbox is closed and the request is refused with
 * the finished state named. */
export async function followUpTask(deps: ControlClientDeps, target: SteerTarget): Promise<FollowUpReport> {
	return deliverControlRequest(deps, target, LANE["follow-up"]);
}
