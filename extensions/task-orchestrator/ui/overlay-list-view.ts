// The inspector's list pane as one flat document: section headers and the task,
// peer and message rows under them, built from the same formatters the frame
// used to render them individually. The document carries ids so the cursor can
// name a row across polls, and no row cap, pager or group budget.
import type { Theme } from "@earendil-works/pi-coding-agent";

import { taskMetadata } from "../model/task-label.ts";
import { isActiveTask, isFailedTask, taskState, type PueueTask } from "../model/task-state.ts";
import type { OverlayTextMetrics } from "./overlay-layout.ts";
import { fitTaskSummary } from "./overlay-layout.ts";
import { buildDocument, type DocRow, type DocRowInput, type DocSection } from "./overlay-document.ts";
import { hasMessageTraffic, messageDocRows, messageRows, messageSectionTitle, type PeerMessages } from "./message-section.ts";
import { peerDocRows, peerSectionTitle, type PeerRow } from "./peer-section.ts";
import { commandFor, statusPresentation, statusText, timeText } from "./task-row-format.ts";

export interface ListDocumentInput {
	theme: Theme;
	metrics: OverlayTextMetrics;
	/** Content width available to the list rows. */
	width: number;
	agents: readonly PueueTask[];
	shells: readonly PueueTask[];
	peers: readonly PeerRow[];
	messages: PeerMessages;
	nowIso?: string;
	/** Row id under the document cursor; its row draws the pointer. */
	cursorId?: string;
	/** Replaces the task rows when there are none (a loading or empty line). */
	emptyText?: string;
	/** Summary line above the sections when there is active work. */
	summary?: string;
}

function taskRow(task: PueueTask, input: ListDocumentInput): DocRowInput {
	const { theme, metrics, width, nowIso } = input;
	const presentation = statusPresentation(task);
	const pointer = input.cursorId === `task:${task.id}` ? theme.fg("accent", "❯") : " ";
	const id = `#${task.id}`.padEnd(5);
	const state = theme.fg(presentation.color, statusText(task).padEnd(13));
	const time = timeText(task, nowIso).padEnd(9);
	const prefixVisible = 1 + 1 + 5 + 1 + 13 + 1 + 9 + 1;
	const avail = Math.max(0, width - prefixVisible - 1);
	const deps = taskMetadata(task).chainAfter ?? [];
	const cmd = fitTaskSummary(commandFor(task), deps.length > 0 ? deps : undefined, avail, metrics);
	return { kind: "task", id: `task:${task.id}`, taskId: task.id, text: ` ${pointer} ${id} ${state} ${time} ${cmd}` };
}

function peerSection(input: ListDocumentInput): DocSection {
	const { theme, width, peers } = input;
	const focusedInstanceId =
		input.cursorId === undefined ? undefined : peers.find((row) => `peer:${row.instanceId}` === input.cursorId)?.instanceId;
	return {
		id: "peers",
		title: peerSectionTitle(peers.length, theme),
		rows: peerDocRows(peers, width, theme, focusedInstanceId),
	};
}

/** The Messages section: a header with the counts, then one row per message,
 * newest first — the same shape as the task and peer sections. Enter on a row
 * opens the pane for that message's body. */
function messageSection(input: ListDocumentInput): DocSection {
	const { theme, width, messages } = input;
	if (!hasMessageTraffic(messages)) return { id: "messages", title: "", rows: [] };
	return {
		id: "messages",
		title: messageSectionTitle(messages, width, theme),
		rows: messageDocRows(messageRows(messages), width, theme, input.cursorId),
	};
}

function taskSections(input: ListDocumentInput): DocSection[] {
	const sections: DocSection[] = [];
	const agents = input.agents.map((task) => taskRow(task, input));
	const shells = input.shells.map((task) => taskRow(task, input));
	if (agents.length > 0) {
		sections.push({ id: "subagents", title: ` ${input.theme.fg("accent", input.theme.bold(`Subagents (${agents.length})`))}`, rows: agents });
	}
	if (shells.length > 0) {
		sections.push({ id: "shell", title: ` ${input.theme.fg("accent", input.theme.bold(`Shell commands (${shells.length})`))}`, rows: shells });
	}
	return sections;
}

/** One blank row above a section: a section-kind row with no title, so the
 * cursor never rests on it (3A) and it carries no range hint (1A). */
function gapSection(id: string): DocSection {
	return { id: `${id}-gap`, title: "", rows: [{ kind: "section", id: `section:${id}-gap`, text: "" }] };
}

/** The whole list pane as one flat document, in Subagents, Shell, Peers, Messages order.
 *
 * A section header carries no range hint of its own: the caller appends
 * "[from-to of total]" to a section header only when the viewport shows the
 * header and at least one of its rows; rows below an off-screen header carry
 * no hint. The hint is appended after the viewport slice, so it is only ever
 * drawn for a header that is on screen. */
export function buildListDocument(input: ListDocumentInput): DocRow[] {
	// Only sections that have rows survive: an empty header is a label for
	// nothing, and its gap would be a stray blank.
	const blocks: DocSection[] = [];
	for (const section of taskSections(input)) {
		if (section.rows.length > 0) blocks.push(section);
	}
	const peers = peerSection(input);
	if (peers.rows.length > 0) blocks.push(peers);
	const messages = messageSection(input);
	if (messages.rows.length > 0) blocks.push(messages);

	// The summary and the empty/loading line are not data sections: they are
	// lead rows the document always carries when they apply, so they cannot be
	// dropped by the empty-section rule.
	const lead: DocRow[] = [];
	if (input.summary !== undefined) {
		lead.push({ kind: "section", id: "section:summary", title: input.summary, text: input.summary });
		// The summary fence is two rows: the line and a blank under it. The
		// blank keeps the list column aligned with the details column, which
		// is composited row by row.
		lead.push({ kind: "section", id: "section:summary-gap", text: "" });
	}
	const hasTasks = input.agents.length + input.shells.length > 0;
	if (!hasTasks && input.emptyText !== undefined) {
		lead.push({ kind: "section", id: "section:empty", title: input.emptyText, text: input.emptyText });
		if (blocks.length > 0) lead.push({ kind: "section", id: "section:empty-gap", text: "" });
	}
	// One blank row separates each section from the one above it. The lead
	// already ends in a blank, so the first block needs no gap of its own.
	const sections: DocSection[] = [];
	blocks.forEach((block, index) => {
		if (index > 0) sections.push(gapSection(block.id ?? block.title));
		sections.push(block);
	});
	return [...lead, ...buildDocument(sections)];
}

/** Overlay list order: active first, then failed, then newest by
 * `created_at` (ties by id descending). */
export function sortTasks(tasks: readonly PueueTask[]): PueueTask[] {
	return [...tasks].sort((left, right) => {
		const leftActive = isActiveTask(left);
		const rightActive = isActiveTask(right);
		if (leftActive !== rightActive) return leftActive ? -1 : 1;
		const leftFailed = isFailedTask(left);
		const rightFailed = isFailedTask(right);
		if (leftFailed !== rightFailed) return leftFailed ? -1 : 1;
		const leftCreated = typeof left.created_at === "string" ? Date.parse(left.created_at) : 0;
		const rightCreated = typeof right.created_at === "string" ? Date.parse(right.created_at) : 0;
		if (leftCreated !== rightCreated) return rightCreated - leftCreated;
		return right.id - left.id;
	});
}
