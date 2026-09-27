// notification-format.ts
//
// The notification-body seam (grilling rounds 1–3, settled 2026-09-27):
// one kind-aware formatOutput(kind, data) owns the five body shapes that
// used to be assembled inline at five index.ts sites (sendFollowUpBody,
// the immediate notifier lines, manualStopBody, the superseded note, the
// vanish note).
//
// Depth: field ordering, conditional omission per kind, XML escaping, and
// the shell/subagent output-block gate all live here — callers pass raw
// data (capturedOutput, subagentAgent, pre-built graph lines) and never
// reassemble a body. The per-kind field matrix below IS the knowledge the
// seam exists to centralize; NotificationData is one optional-field bag,
// so irrelevant fields for a kind are simply ignored.
//
// Guidance strings (footer instruction, manual-stop inspect clause) sit
// beside their only consumer — the notification bodies — so wording fixes
// land once. The `<recent-output>` note stays inside its formatter in
// subagent-output.ts; the `<truncated>` marker exports from chain-graph.ts
// beside the `<task-N>` renderer.

import {
	extractSubagentFinalOutput,
	formatRecentOutputBlock,
	formatSubagentResultBlock,
} from "./subagent-output.ts";
import { LOG_LINES } from "./pueue-process.ts";

export type NotificationKind =
	| "followUp"
	| "immediate"
	| "manualStop"
	| "superseded"
	| "vanished";

export type NotificationData = {
	/** Task id as rendered into `<task-id>` (stringified before escaping). */
	id?: string | number;
	status?: string;
	result?: string;
	exitCode?: number;
	age?: string;
	command?: string;
	completionInstruction?: string;
	/** manualStop / superseded / vanished body note (pre-composed prose). */
	note?: string;
	/** Pre-built `<task-N>` graph lines (followUp only — built by the graph module). */
	graphLines?: string[];
	/** Raw captured tail; formatOutput picks <recent-output> vs <subagent-result>. */
	capturedOutput?: string;
	/** Set for subagent tasks: switches the output-block gate. */
	subagentAgent?: string;
};

// Same escaping contract as index.ts / chain-graph.ts: five-entity replace.
function escapeXml(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

/** Static review directive emitted when a follow-up carries a subagent result. */
export const REVIEW_SUBAGENT_DIRECTIVE = "Review the subagent result and continue the user's task.";

/** Static footer instruction (followUp + immediate bodies) — two-tier
 * honesty (settled R2-Q2): shell tasks get the concrete tail length
 * `bg_task action=status` actually returns (LOG_LINES); subagent bodies
 * carry no <recent-output>, so point at state, never at output that was
 * never shown. */
function footerInstruction(data: NotificationData): string {
	const guidance = data.subagentAgent
		? `Use bg_task action=status id=${escapeXml(data.id)} to check its state.`
		: `Use bg_task action=status id=${escapeXml(data.id)} to see its last ${LOG_LINES} log lines.`;
	return `  <instruction>${guidance}</instruction>`;
}

/** Inspect clause inside the manual-stop note (kept beside its wording). */
export function manualStopInspectClause(id: string | number): string {
	return `Inspect partial output via bg_task action=status id=${String(id)} if the result matters for your next step, otherwise move forward`;
}

function notificationOpen(): string[] {
	return ["<background-task-notification>"];
}

function followUpLines(data: NotificationData): string[] {
	// Shell/subagent gate (was inline at index.ts sendFollowUpBody): shell
	// tasks get the bounded tail preview, subagent tasks the shaped result
	// block — never both, never raw JSON.
	const subagentResult = data.subagentAgent
		? extractSubagentFinalOutput(data.capturedOutput)
		: undefined;
	const recentOutput = !data.subagentAgent
		? formatRecentOutputBlock(data.capturedOutput, escapeXml)
		: [];
	return [
		...notificationOpen(),
		`  <task-id>${escapeXml(data.id)}</task-id>`,
		`  <status>${escapeXml(data.status)}</status>`,
		...(data.result ? [`  <result>${escapeXml(data.result)}</result>`] : []),
		...(data.exitCode === undefined ? [] : [`  <exit-code>${data.exitCode}</exit-code>`]),
		...(data.age ? [`  <age>${escapeXml(data.age)}</age>`] : []),
		`  <command>${escapeXml(data.command)}</command>`,
		...(data.completionInstruction ? [`  <completion-instruction>${escapeXml(data.completionInstruction)}</completion-instruction>`] : []),
		...(data.graphLines ?? []),
		...recentOutput,
		...formatSubagentResultBlock(subagentResult, escapeXml),
		...(subagentResult ? [`  <instruction>${REVIEW_SUBAGENT_DIRECTIVE}</instruction>`] : []),
		footerInstruction(data),
		"</background-task-notification>",
	];
}

function immediateLines(data: NotificationData): string[] {
	// Notify-mode body: metadata only — no graph, no output blocks.
	return [
		...notificationOpen(),
		`  <task-id>${escapeXml(data.id)}</task-id>`,
		`  <status>${escapeXml(data.status)}</status>`,
		...(data.result ? [`  <result>${escapeXml(data.result)}</result>`] : []),
		...(data.exitCode === undefined ? [] : [`  <exit-code>${data.exitCode}</exit-code>`]),
		...(data.age ? [`  <age>${escapeXml(data.age)}</age>`] : []),
		`  <command>${escapeXml(data.command)}</command>`,
		...(data.completionInstruction ? [`  <completion-instruction>${escapeXml(data.completionInstruction)}</completion-instruction>`] : []),
		footerInstruction(data),
		"</background-task-notification>",
	];
}

function manualStopLines(data: NotificationData): string[] {
	// Silenced/manual-stop body: no command, no exit-code — the note
	// carries the inspect guidance instead of the footer instruction.
	return [
		...notificationOpen(),
		`  <task-id>${escapeXml(data.id)}</task-id>`,
		`  <status>${escapeXml(data.status)}</status>`,
		...(data.result ? [`  <result>${escapeXml(data.result)}</result>`] : []),
		...(typeof data.age === "string" ? [`  <age>${escapeXml(data.age)}</age>`] : []),
		`  <note>${escapeXml(data.note)}</note>`,
		"</background-task-notification>",
	];
}

function eventNoteLines(status: string, data: NotificationData): string[] {
	// Superseded / vanish one-shot notes: id + status + preview + prose.
	return [
		...notificationOpen(),
		`  <task-id>${escapeXml(data.id)}</task-id>`,
		`  <status>${escapeXml(status)}</status>`,
		`  <command>${escapeXml(data.command)}</command>`,
		`  <note>${escapeXml(data.note)}</note>`,
		"</background-task-notification>",
	];
}

/** Render the body for `kind` as a joined string (send-ready). */
export function formatOutput(kind: NotificationKind, data: NotificationData = {}): string {
	let lines: string[];
	switch (kind) {
		case "followUp":
			lines = followUpLines(data);
			break;
		case "immediate":
			lines = immediateLines(data);
			break;
		case "manualStop":
			lines = manualStopLines(data);
			break;
		case "superseded":
			lines = eventNoteLines("superseded", data);
			break;
		case "vanished":
			lines = eventNoteLines("vanished", data);
			break;
	}
	return lines.join("\n");
}
