// inbox-action.ts — the control-channel action, shared by the `subagent`
// and `bg_task` tools.
//
// One action, four ops:
//   op=read      (default) report the inbox state
//   op=steer     deliver a mid-run correction
//   op=followup  queue end-of-run work
//   op=close     close the inbox so further requests are refused
//
// The `subagent` tool is the primary surface — the inbox exists only for
// subagents, so that is where steering belongs. `bg_task` keeps a
// read-only `op=read` path so a subagent dispatched by another extension
// or a chain link can still be inspected (spec requirement 44).
//
// This module owns TWO facts about a control call, and both callers read
// them from here so they cannot disagree:
//   - which calls are control calls (controlTargetId)
//   - what a control call looks like on the card (renderControlCard)
// The card must agree with execute() about those, or the card shows a
// dispatch form for a steer — which is exactly the display defect this
// module's card half was written to fix.
//
// This module is SDK-free on purpose: it takes the task, the delivery
// lookup and the pueue log reader as inputs and returns plain text plus
// a details object. Both callers own their own tool-result shape.

import { cancelControlInbox, controlInboxStatus, CONTROL_DEADLINE_MS, followUpTask, runPeerIdentity, steerTask, type ControlClientDeps, type ControlInboxTarget } from "./control-client.ts";
import { resolveRunPeer } from "./run-identity.ts";
import { displayId, taskState, type PueueTask } from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";
import { firstLineSummary } from "../ui/overlay-layout.ts";
import { stripTerminalEscapes } from "../ui/terminal-escapes.ts";
import { cutByGrapheme } from "../../lib/output-limits.ts";
import { shortRef } from "../peer/display-identity.ts";

/** The four control-channel operations. */
export type InboxOp = "read" | "steer" | "followup" | "close";

/** A control-inbox operation request against one task. */
export type InboxActionRequest = {
	/** The op to perform. */
	op: InboxOp;
	/** The task the op addresses. */
	task: PueueTask;
	/** The task's numeric pueue id. */
	numericId: number;
	/** The message to deliver. Required for op=steer and op=followup. */
	message?: string;
	/** The session id, for the normalized task details. */
	sessionId?: string;
	/** Reads the controlInbox path recorded for the task, if any. */
	controlInboxOf: (numericId: number) => string | undefined;
	/** Reads the child's log lines. Used to wait for the runner's outcome. */
	readLog: (numericId: number) => Promise<string>;
	/** Called after a delivery so the caller can refresh its footer. */
	refresh?: () => Promise<void>;
};

/** The outcome of an inbox action. */
export type InboxActionResult = {
	/** The message shown to the caller. */
	text: string;
	/** Structured details for the tool result. */
	details: Record<string, unknown>;
	/** True when the op was refused. */
	refused: boolean;
};

/** Parse the raw `op` parameter. An absent op means read. An unknown op
 * is a caller error, not a silent fallback — a typo must not look like a
 * successful read. */
export function parseInboxOp(op: string | undefined): { op: InboxOp } | { error: string } {
	if (op === undefined || op === "read") return { op: "read" };
	if (op === "steer" || op === "followup" || op === "close") return { op };
	return { error: `Unknown inbox op "${op}". Use op=read, op=steer, op=followup, or op=close.` };
}

/**
 * The control-channel target id carried by a call's args, or undefined when
 * the call is a dispatch.
 *
 * One owner, because the card and execute() must agree on which calls
 * address an already-dispatched subagent. When they disagree, the card
 * shows a dispatch form for a steer — the display defect this function
 * exists to make impossible.
 */
export function controlTargetId(args: { id?: unknown }): string | undefined {
	if (typeof args.id !== "string") return undefined;
	const trimmed = args.id.trim();
	return trimmed === "" ? undefined : trimmed;
}

/**
 * The theme surface a card needs. Structural rather than an SDK type, so
 * this module stays SDK-free.
 */
export type CardTheme = {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
};

/** The control-card preview budget for a message body, in characters. */
export const CARD_MESSAGE_CHARS = 60;

/**
 * The control-card header budget, in characters.
 *
 * The header is `subagent inbox id=<id> op=<op>`. Two independent field
 * budgets could still add up to more than one terminal row, and `Text`
 * wraps a row that overflows — so the header is bounded as a whole, and
 * the id absorbs the cut because the op is the shorter, more important
 * field.
 */
export const CARD_HEADER_CHARS = 80;

/** The fixed part of the header: "subagent inbox id=" and " op=". */
const CARD_HEADER_FIXED = "subagent inbox id=".length + " op=".length;

/** The most an op may take. Every real op is at most "followup". */
const CARD_OP_CHARS = 24;

/**
 * Prepare task-supplied text for a card row.
 *
 * Terminal escapes are stripped, and so are the line breaks that survive
 * stripping: `stripTerminalEscapes` keeps `\n`, `\r` and `\t`, and a
 * newline or carriage return inside a card row tears the TUI grid while a
 * tab shifts the rest of the row.
 *
 * `\n` is KEPT here, because the message preview counts the lines it
 * drops and reports the count — flattening the newlines first would
 * turn that cut into a silent one.
 */
function displayText(value: string): string {
	return stripTerminalEscapes(value).replace(/[\r\t]+/g, " ");
}

/**
 * Flatten a value that must occupy exactly one card row.
 *
 * Unlike the message preview, an identifier is not prose: a newline in an
 * id is not "more content" to report, it is one value that has to fit on
 * the row. So the line breaks become spaces and the value is bounded.
 */
function displayField(value: string, maxChars: number): string {
	const flat = displayText(value).replace(/\n+/g, " ").trim();
	if (flat.length <= maxChars) return flat;
	return `${cutByGrapheme(flat, maxChars - 1)}…`;
}

/**
 * Render the call card for a control-channel call.
 *
 * The card names the target and the op, and — for the two ops that carry
 * one — the message. It deliberately does NOT show the dispatch-only
 * params (agent, model, thinking level, wake mode, worktree, after): a
 * control call does not act on them, so advertising them on the card
 * would be a lie about the call (ADR-0005 — a parameter that cannot act
 * must not be advertised).
 *
 * Only `steer` and `followup` show a message. A message passed with
 * `op=read` is ignored by execute(), so showing it would display a
 * payload that never lands.
 *
 * The message and the id are task-derived text reaching a display sink, so
 * terminal escapes are stripped from both, and the values are flattened
 * to one physical row each (a newline inside a card row tears the TUI
 * grid).
 */
export function renderControlCard(
	args: { id?: unknown; op?: unknown; message?: unknown },
	theme: CardTheme,
): string {
	const id = controlTargetId(args);
	const parsed = parseInboxOp(typeof args.op === "string" ? args.op : undefined);
	// An unknown op still renders: execute() refuses it with the reason,
	// so the card must show what was attempted rather than hide the call.
	const op = "error" in parsed ? String(args.op) : parsed.op;
	let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", "inbox");
	// The id is displayed flattened and stripped but ADDRESSED raw:
	// controlTargetId() returned the trimmed id execute() uses to find the
	// task, so normalizing it here cannot change which task is controlled.
	//
	// The op is budgeted first (it is the shorter, more important field)
	// and the id takes what is left, so the header stays on one row.
	// An empty op renders no "op=" at all — a trailing empty field is
	// noise, and parseInboxOp refuses a blank op anyway.
	const opField = displayField(op, CARD_OP_CHARS);
	const idBudget = Math.max(8, CARD_HEADER_CHARS - CARD_HEADER_FIXED - opField.length);
	// The id is sanitized for display, so an id made only of escapes
	// sanitizes to nothing — and an empty "id=" would be a dangling
	// field on the card.
	const idField = id !== undefined ? displayField(id, idBudget) : "";
	if (idField !== "") text += theme.fg("muted", ` id=${idField}`);
	if (opField !== "") text += theme.fg("muted", ` op=${opField}`);
	if (op === "steer" || op === "followup") {
		const message = typeof args.message === "string" ? args.message : "";
		// Two emptiness tests, because the message can be non-empty in
		// two different ways. A message of only blank lines is non-empty
		// but has no first line to show, and firstLineSummary would
		// report that as " (+N lines)" — a stray row for a message
		// execute() refuses. A message of only escape sequences formats
		// to nothing. The SUMMARY decides, so neither leaves a blank
		// preview row behind.
		const cleaned = displayText(message);
		if (cleaned.trim() !== "") {
			const summary = firstLineSummary(cleaned, CARD_MESSAGE_CHARS);
			if (summary !== "") {
				text += `\n  ${theme.fg("dim", summary)}`;
			}
		}
	}
	return text;
}

/** Build the pueue log reader the control client needs. The caller
 * supplies the raw read so this module stays free of the pueue backend. */
export function controlClientDeps(readLog: (numericId: number) => Promise<string>): ControlClientDeps {
	return {
		readLog,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		// Bounded wait for the child's outcome line: the watch ticks every
		// 250ms, so a healthy child reports well inside this; past it the
		// request is still queued and "pending" is the honest answer.
		// This is the effective deadline for every caller — the client
		// module's own default is only a fallback for a caller that
		// builds its own deps.
		deadlineMs: CONTROL_DEADLINE_MS,
		pollMs: 500,
	};
}

/** The peer address this run published (#219), resolved through the shared
 * target resolver so a Pueue id means the same thing here as it does to the
 * messaging tools. The identity itself comes from the control inbox; this
 * only turns it into the session the parent can address. */
function peerIdentitySentence(target: ControlInboxTarget, numericId: number): string {
	const resolved = resolveRunPeer(`pueue:${numericId}`, {
		sessions: [],
		subagents: [{ taskId: numericId, agentName: target.subagentAgent }],
		identityOf: () => {
			const identity = runPeerIdentity(target);
			return identity.ok ? { identity: identity.identity } : { reason: identity.reason };
		},
	});
	if (!resolved.ok) return `Peer identity: ${resolved.reason}.`;
	const { name, instanceId } = resolved.session;
	return `Peer identity: ${name} [${shortRef(instanceId)}].`;
}

/** Run one control-channel operation against one task. */
export async function runInboxAction(request: InboxActionRequest): Promise<InboxActionResult> {
	const { op, task, numericId, sessionId } = request;
	const details: Record<string, unknown> = {};
	const target = {
		numericId,
		subagentAgent: taskMetadata(task).subagentAgent,
		controlInbox: request.controlInboxOf(numericId),
	};

	if (op === "read") {
		const status = controlInboxStatus(target);
		if (!status.ok) return { text: `Control-inbox status for ${displayId(numericId)}: ${status.reason}`, details, refused: true };
		const parts = [
			`inbox ${status.exists ? "exists" : "is missing"}`,
			status.closed ? "closed" : "open",
			`${status.pendingSteer} pending steer(s)`,
			`${status.pendingFollowUp} pending follow-up(s)`,
		];
		if (status.rejected > 0) parts.push(`${status.rejected} rejected`);
		return {
			text: `Control-inbox status for ${displayId(numericId)}: ${parts.join(", ")}. ${peerIdentitySentence(target, numericId)}`,
			details: { ...details, controlInbox: status },
			refused: false,
		};
	}

	if (op === "close") {
		const cancelled = cancelControlInbox(target);
		if (!cancelled.ok) return { text: `Control-inbox cancel for ${displayId(numericId)}: ${cancelled.reason}`, details, refused: true };
		const how = cancelled.alreadyClosed ? "was already closed" : "is now closed — further requests are refused";
		return {
			text: `Control-inbox cancel for ${displayId(numericId)}: ${how}. Requests already accepted still drain; use action=kill to stop the process.`,
			details: { ...details, controlInbox: cancelled },
			refused: false,
		};
	}

	// op=steer and op=followup deliver a message. All the refusal and
	// outcome logic lives in control-client.ts — this arm only assembles
	// the target from daemon + delivery state.
	const deliver = op === "steer" ? steerTask : followUpTask;
	// The label the user reads the outcome under. One table so the
	// refusal, the outcome, and the action name cannot disagree about
	// which operation ran.
	const label = op === "steer" ? "Steer" : "Follow-up";
	const report = await deliver(controlClientDeps(request.readLog), {
		numericId,
		state: taskState(task).state,
		subagentAgent: taskMetadata(task).subagentAgent,
		controlInbox: request.controlInboxOf(numericId),
		message: request.message ?? "",
	});
	await request.refresh?.();
	if (!report.ok) {
		return {
			text: `${label} refused for ${displayId(numericId)}: ${report.reason}`,
			details,
			refused: true,
		};
	}
	const outcomeText =
		report.outcome === "pending"
			? op === "steer"
				? "queued — the runner has not reported an outcome yet; it will be applied on its next watch tick"
				: "queued — the runner has not reported an outcome yet; it will be applied on its next watch tick and run when the current work ends"
			: `${report.outcome} by the runner (request ${report.requestId})`;
	return {
		text: `${label} ${outcomeText} for ${displayId(numericId)}.`,
		details,
		refused: false,
	};
}
