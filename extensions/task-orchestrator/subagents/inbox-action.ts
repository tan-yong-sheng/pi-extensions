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
// This module is SDK-free on purpose: it takes the task, the delivery
// lookup and the pueue log reader as inputs and returns plain text plus
// a details object. Both callers own their own tool-result shape.

import { cancelControlInbox, controlInboxStatus, CONTROL_DEADLINE_MS, followUpTask, steerTask, type ControlClientDeps } from "./control-client.ts";
import { displayId, taskState, type PueueTask } from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";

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
			text: `Control-inbox status for ${displayId(numericId)}: ${parts.join(", ")}.`,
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
