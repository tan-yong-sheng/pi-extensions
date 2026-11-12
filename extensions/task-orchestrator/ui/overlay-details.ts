import type { Theme } from "@earendil-works/pi-coding-agent";
import { boundedTail, boundedText } from "../../lib/output-limits.ts";
import { extractLogActivity, extractLogError, extractSubagentFinalOutput, SUBAGENT_RESULT_MAX_CHARS } from "../delivery/subagent-output.ts";
import { taskMetadata } from "../model/task-label.ts";
import { formatToolCall, type DisplayItem } from "../model/tool-call-format.ts";
import { formatDuration, isStoppedResult, taskActivity, taskState, taskTiming, type PueueTask } from "../model/task-state.ts";
import { findWorktreeRecord } from "./worktree-record.ts";
import { inboxCounts, inboxPendingRows, type InboxState } from "./inbox-state.ts";
import { fitBody, fitField, fitStyledBody, type OverlayTextMetrics } from "./overlay-layout.ts";
import {
	commandFor,
	completionText,
	formatWallClock,
	scheduleCountdown,
	shortPath,
	statusPresentation,
	statusText,
	wakeText,
} from "./task-row-format.ts";

/**
 * Details pane: the field block and log body for ONE task, as plain rows.
 *
 * Why this module exists: these rows were built inline in a 460-line
 * `render()`, interleaved with list windowing, chrome arithmetic and frame
 * composition. "What does the Details pane say?" could not be read or changed
 * without the whole overlay around it.
 *
 * Callers learn: hand me a task, its sibling tasks (for dependency labels),
 * the log text and a width, and I return the rows. What stays inside: field
 * order, which fields are conditional, how an edge is labelled, and the
 * Output/Recent-Logs split. A subagent's log is a `--mode json` event stream,
 * so that section renders as one activity row per action (`→ read …`) the way
 * the inline subagent card does, instead of raw JSON at the human.
 *
 * Deliberately NOT here: the pager and the scroll window. Those are viewport
 * concerns that depend on the row budget, so they stay with the frame
 * composer that owns the budget. This module never truncates vertically.
 */
export type DetailsInput = {
	task: PueueTask;
	/** Sibling tasks in the session, for `Waits on` / `Needed by` labels. */
	siblings: PueueTask[];
	theme: Theme;
	metrics: OverlayTextMetrics;
	/** Columns available inside the pane. */
	width: number;
	/** Raw log text for the task, or "" when absent. */
	output: string;
	/** Why the task has no output yet (queued/stashed/paused), else null. */
	pendingReason: string | null;
	/** True while the log fetch is in flight. */
	loading: boolean;
	/** Last log-mtime for the activity row, when known. */
	activityMtime: number | undefined;
	/** Fixed now for deterministic golden-frame tests. */
	nowIso?: string;
	/** Full-output mode (`o`): the deep log is already in `output`, so this only
	 * lifts the display bounds and the activity cap. */
	deep?: boolean;
	/** Control-inbox state for the task, for the `Inbox` row. Undefined when
	 * the task has no control inbox, or when the inbox has nothing to report
	 * (no pending, delivered, or rejected requests) — then no row is shown. */
	inbox?: InboxState | undefined;
};

/** Activity rows kept in the default view. Ten matches the inline card's
 * collapsed item count, so `o` means the same thing in both surfaces: show
 * the rest. */
export const ACTIVITY_ITEM_CAP = 10;

/** Prose lines kept per activity item — the inline card's collapsed preview.
 * The pane scrolls, but an agent that writes forty lines of preamble between
 * tool calls would bury the `→` rows this section exists to show. */
export const ACTIVITY_TEXT_PREVIEW_LINES = 3;

/** Character budget for the activity section in the DEFAULT view — the same
 * bound the raw tail gets, so the two sections cost the same to render.
 *
 * It is a CHARACTER budget, not an item count, because item count alone does
 * not bound the work: one log event can carry a megabyte of prose (a tool
 * result echoed into a message), and a single such item wraps into tens of
 * thousands of rows at a narrow pane width. Measured on a synthetic 5 MB log
 * line: 50,518 rows and 2.1 s per render, every poll tick and every
 * keypress. Bounded by characters, the same input costs ~1,000 rows and
 * ~40 ms. */
export const ACTIVITY_MAX_CHARS = 4_000;

/** The shallow budget for a raw body section (the log tail, a failure
 * message). One name for one budget: the body and the error beside it are
 * the same kind of text and must be bounded the same way. */
export const BODY_MAX_CHARS = 4_000;

/** Pending control messages shown in the Inbox section. The section shares
 * the Details window with the log, so the messages yield before the log
 * does — but they cannot be unbounded either, or one busy inbox would push
 * the output the reader came for off-screen. */
export const INBOX_MESSAGE_CAP = 4;

/** Rows one pending message may take. A message is usually one line; this
 * bound is the escape hatch for a long instruction, not the target. */
export const INBOX_MESSAGE_MAX_ROWS = 4;

/** Body bound in full-output mode. The fetch already caps the line count, but a
 * single log line can be megabytes (a JSON event carrying a file read), and
 * `fitBody` re-wraps the WHOLE body on every render — every poll tick and every
 * keypress. 100k characters measures ~40 ms per re-wrap, which keeps scrolling
 * responsive; past it the truncation marker says the view is still a tail,
 * which it is. */
export const DEEP_OUTPUT_MAX_CHARS = 100_000;

/** One dependency edge, labelled with the dependency's current state. */
function dependencyLabel(id: number, siblings: PueueTask[]): string {
	const dep = siblings.find((t) => t.id === id);
	if (!dep) return `#${id} (unknown)`;
	const st = taskState(dep);
	let label = `◷ ${st.state}`;
	if (st.state === "done") {
		if (st.result === "success") label = "✓ Completed";
		else if (isStoppedResult(st.result)) label = "■ Stopped";
		else label = "✗ Failed";
	} else if (st.state === "running") {
		label = "● Running";
	}
	return `#${id} (${label})`;
}

/** Build the Details rows, pinned header first. */
export function buildDetailsRows(input: DetailsInput): string[] {
	const { task, siblings, theme, metrics, width, output, pendingReason, loading } = input;
	const rows: string[] = [];
	// Label, escape-strip, width budget, hanging indent and the per-field row
	// cap all live in `fitField`; this call site supplies label + value + width.
	const addField = (label: string, value: string) => {
		for (const line of fitField(label, value, width, metrics)) rows.push(line);
	};

	const status = taskState(task);
	const presentation = statusPresentation(task);
	const timing = taskTiming(task);
	const meta = taskMetadata(task);
	const parsedNow = input.nowIso === undefined
		? Date.now()
		: Date.parse(input.nowIso);
	const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();

	// Pinned header: the one line that says which task these fields describe,
	// so a scrolled pane never loses its subject.
	rows.push(` ${theme.fg("accent", theme.bold(`Details · #${task.id}`))}`);
	// Status carries the runtime beside the state (`● Running · 3m 12s`); the
	// wall-clock stamps get their own rows below.
	const duration = timing.startedAt && (status.state !== "done" || timing.finishedAt)
		? formatDuration(timing.startedAt, timing.finishedAt, nowMs)
		: undefined;
	// Routed through the field fitter like every other value: a long runtime
	// (`· 3d 4h`) or a narrow pane would otherwise emit a Status row wider than
	// the pane, which the frame then clips mid-word.
	addField("Status      ", `${theme.fg(presentation.color, `${statusText(task)}${duration ? ` · ${duration}` : ""}`)}`);

	// A delayed stash's trigger time is a state fact, not output: it sits
	// beside Status instead of hiding inside the (log-less) output block.
	// Absolute first; one shared `now` keeps the stamp and countdown in step.
	if (timing.scheduledAt) {
		const absolute = formatWallClock(timing.scheduledAt, nowMs);
		const remaining = scheduleCountdown(timing.scheduledAt, false, () => nowMs);
		if (absolute && remaining) addField("Starts      ", `${absolute} (${remaining})`);
	}
	// Wall-clock end for a finished task: Status shows runtime, never when that
	// was, so nothing anchored a done task to the clock.
	if (timing.finishedAt) {
		const ended = formatWallClock(timing.finishedAt, nowMs);
		if (ended) addField("Ended       ", ended);
	}

	if (meta.chainAfter && meta.chainAfter.length > 0) {
		addField("Waits on     ", meta.chainAfter.map((id) => dependencyLabel(id, siblings)).join(", "));
	}
	// Who waits on ME — reverse `chainAfter` scan, session-local, no daemon.
	const downstream = siblings
		.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(task.id))
		.map((t) => t.id)
		.sort((a, b) => a - b);
	if (downstream.length > 0) {
		addField("Needed by    ", downstream.map((id) => dependencyLabel(id, siblings)).join(", "));
	}

	if (meta.subagentAgent) {
		const thinking = meta.subagentThinking ? ` (${meta.subagentThinking})` : "";
		addField("Agent       ", `${meta.subagentAgent}${meta.subagentModel ? ` · ${meta.subagentModel}` : ""}${thinking}`);
		if (meta.subagentTaskPreview) addField("Task        ", meta.subagentTaskPreview);
	}
	// A subagent's display command duplicates the Agent line above, so show the
	// raw pueue command instead (truthful + copy-pasteable).
	addField("Command     ", meta.subagentAgent ? String(task.original_command ?? task.command ?? "") : commandFor(task));
	addField("Directory   ", shortPath(task.path, Math.max(10, width - 14), metrics));
	// The one Details fact that feeds an id-free CLI verb.
	if (typeof task.group === "string" && task.group) addField("Group       ", task.group);

	// Worktree line: only when the daemon path matches a registry record.
	// Best-effort and synchronous; a failure renders no line.
	try {
		const record = findWorktreeRecord(String(task.path ?? ""));
		if (record) addField("Worktree    ", `${record.path} (${record.branch})`);
	} catch {
		// Best-effort: never break Details on registry failure.
	}

	addField("Completion  ", completionText(task));
	addField("Wake        ", wakeText(task, theme));
	// Activity recency (last-log-output time). Missing/stale → no row.
	try {
		const activity = taskActivity(task, nowMs, input.activityMtime);
		if (activity) addField(activity.label, activity.value);
	} catch {
		// Best-effort: never break Details on a recency failure.
	}
	if (status.exitCode !== undefined) {
		addField("Exit code    ", String(status.exitCode));
	}

	// Kind-aware payload: a finished-success task shows its OUTPUT (extracted
	// final text for a subagent, the raw tail for a shell task); every other
	// state keeps the live RECENT LOGS. A subagent's log is the child's
	// `--mode json` event stream, so it renders as activity rows — one `→` line
	// per tool call, the inline card's shape — rather than the raw JSON the
	// stream is made of. A stream that yields no items (older log, plain error
	// text, a log rotated mid-line) and every shell task fall back to the raw
	// tail. A failure gets its error line above the activity: the diagnostic is
	// the error, and the activity says how far the run got before it.
	const finishedOk = status.state === "done" && status.result === "success";
	const deep = input.deep === true;
	const pushBody = (value: string) => {
		for (const line of fitBody(value, width, metrics)) rows.push(line);
	};
	// `fitStyledBody`, not `fitBody`: the parser stripped escapes off every log
	// field already, and stripping again here would remove the theme colours
	// these rows are built from.
	//
	// The section is bounded by CHARACTERS, walking newest-first: the budget
	// must keep the most recent work (the user is reading what the agent is
	// doing NOW), and it must hold even when one item is enormous. Items are
	// rendered into ONE styled block and wrapped once, so the wrap cost is
	// paid on the bounded text rather than on the whole log.
	const pushActivity = (items: DisplayItem[]) => {
		const budget = deep ? DEEP_OUTPUT_MAX_CHARS : ACTIVITY_MAX_CHARS;
		const candidates = deep ? items : items.slice(-ACTIVITY_ITEM_CAP);
		const beyondCap = items.length - candidates.length;

		const activityLine = (item: DisplayItem): string => {
			if (item.type === "text") {
				// Pre-truncated to the budget: a prose item may be a megabyte,
				// and this string is about to be wrapped.
				const preview = item.text.slice(0, budget + 1)
					.split("\n").slice(0, ACTIVITY_TEXT_PREVIEW_LINES);
				return preview.map((line) => theme.fg("toolOutput", line)).join("\n");
			}
			return `${theme.fg("muted", "→ ")}${formatToolCall(item.name, item.args, theme.fg.bind(theme))}`;
		};

		const rendered: string[] = [];
		let used = 0;
		let cutByBudget = false;
		for (let i = candidates.length - 1; i >= 0; i--) {
			const line = activityLine(candidates[i]!);
			const cost = line.length + 1;
			if (used + cost > budget) {
				if (rendered.length === 0) {
					// Even the newest item does not fit: show a bounded piece of
					// IT rather than an empty section.
					rendered.push(boundedText(line, Math.max(0, budget - 1), "activity"));
				}
				cutByBudget = true;
				break;
			}
			rendered.push(line);
			used += cost;
		}
		rendered.reverse();

		if (beyondCap > 0) {
			const noun = beyondCap === 1 ? "action" : "actions";
			rows.push(` ${theme.fg("dim", `… ${beyondCap} earlier ${noun} · o for all`)}`);
		}
		if (cutByBudget) {
			rows.push(` ${theme.fg("dim", `… output cut at ${budget} characters`)}`);
		}
		for (const line of fitStyledBody(rendered.join("\n"), width, metrics)) rows.push(line);
	};

	// The Inbox section: the control channel as its own body, not a field row.
	//
	// Why a section and not a field: the inbox is not an identity fact like
	// `Agent` or `Command` — it is a LIVE channel that changes while the
	// reader is looking at it (a message arrives, the runner consumes it,
	// the inbox closes). It therefore belongs with the log, which is the
	// other mutable thing in this pane.
	//
	// Why not a field: a field is one `Label + value` sentence, and this
	// value is a state machine plus prose. `fitField` capped a field at 12
	// rows — more than the whole Details floor in a stacked pane — and the
	// 72-character preview cut exactly the part the reader needs ("is this
	// the correction I sent?"). A section carries its own body instead.
	//
	// Placement: after the facts, before the log. A pending instruction is
	// the REASON the log looks different from the task you dispatched.
	const inboxCountsText = inboxCounts(input.inbox);
	if (inboxCountsText) {
		rows.push("");
		rows.push(` ${theme.fg("accent", "Inbox")}`);
		rows.push(` ${theme.fg("muted", inboxCountsText)}`);
		// One row per pending message, lane-labelled. The lane says WHEN the
		// message lands — a steer interrupts now, a follow-up lands when the
		// run ends — so it is part of the row, not decoration.
		const pendingRows = inboxPendingRows(input.inbox);
		const shown = pendingRows.slice(0, INBOX_MESSAGE_CAP);
		for (const message of shown) {
			for (const line of fitField(`  ${message.lane}`, message.text, width, metrics, INBOX_MESSAGE_MAX_ROWS)) {
				rows.push(line);
			}
		}
		// The cut is never silent: a reader who sent three messages must be
		// able to tell that only two are shown.
		if (pendingRows.length > shown.length) {
			rows.push(` ${theme.fg("dim", `… ${pendingRows.length - shown.length} more pending`)}`);
		}
	}

	rows.push("");
	// The label names the mode, because the header hint only names the key: a
	// deep pane must not look identical to a shallow one, or the user cannot
	// tell whether `o` did anything. "full" is bounded in fact (the fetch window
	// and the display cap), and the truncation marker states the real cut when
	// one applies — so this label never promises completeness it cannot keep.
	const sectionLabel = `${finishedOk ? "Output" : "Recent Logs"}${deep ? " · full" : ""}`;
	rows.push(` ${theme.fg("accent", sectionLabel)}`);
	if (pendingReason) {
		rows.push(` ${theme.fg("dim", `(${pendingReason})`)}`);
		return rows;
	}
	if (loading) {
		rows.push(` ${theme.fg("dim", "Loading output...")}`);
		return rows;
	}
	if (!output) {
		rows.push(` ${theme.fg("dim", "No output yet")}`);
		return rows;
	}

	const shapedAnswerMissing = finishedOk && !!meta.subagentAgent;
	const extracted = shapedAnswerMissing
		? extractSubagentFinalOutput(output, deep ? DEEP_OUTPUT_MAX_CHARS : SUBAGENT_RESULT_MAX_CHARS)
		: undefined;
	if (extracted) {
		pushBody(extracted);
		return rows;
	}

	// Falling through means there is no shaped answer to show. WHICH fallback
	// follows decides the wording: naming the wrong one is worse than saying
	// nothing, because it sends the reader looking for something that is not
	// there. A run that died mid-turn has tool calls and no final text, so the
	// activity list is what it actually gets.
	const activity = meta.subagentAgent ? extractLogActivity(output) : { items: [], events: 0 };
	if (activity.items.length > 0) {
		if (shapedAnswerMissing) rows.push(` ${theme.fg("dim", "(no final answer in the log — showing the agent's activity)")}`);
		// A failed run's error leads, the way the inline card leads with it: the
		// activity rows say the agent worked, and the error says it died. Raw
		// JSON stays one `o` away, which is what makes this lossless.
		const failure = meta.subagentAgent ? extractLogError(output) : undefined;
		if (failure) {
			const label = failure.stopReason ? ` [${failure.stopReason}]` : "";
			const message = failure.errorMessage ? `${failure.errorMessage}${label}` : label.trim();
			// The failure leads, because it is the diagnosis. But it is log
			// text: `pushBody` only WRAPS, so an unbounded errorMessage would
			// put thousands of rows in the pane on every render. Bound it like
			// the raw body below, keeping the tail — the end of a provider
			// error is the part that names the failure.
			pushBody(boundedTail(message, deep ? DEEP_OUTPUT_MAX_CHARS : BODY_MAX_CHARS, "error"));
		}
		pushActivity(activity.items);
		return rows;
	}
	if (meta.subagentAgent && activity.events > 0) {
		// A REAL event stream with nothing to show in it. The old fallback
		// printed the raw stream here, so the pane answered a question about
		// the agent with the wire format — the exact thing this section
		// exists to replace. The agent may simply not have called a tool yet
		// (or called one outside the fetched window), so say that instead of
		// showing JSON the user never asked to read.
		rows.push(` ${theme.fg("dim", finishedOk
			? "(no final answer and no tool activity in the log)"
			: "(no tool activity in the fetched window — the agent may still be working)")}`);
		return rows;
	}
	if (shapedAnswerMissing) rows.push(` ${theme.fg("dim", "(no final answer in the log — showing the raw tail)")}`);
	// Byte bound first, then the seam (strips escapes, paints columns).
	//
	// The bound keeps the TAIL, because this text is a log tail: the fetched
	// window is the last N lines, and a head-keeping cut would drop the most
	// recent output — exactly what the user pressed `o` to see. The activity
	// view above already walks newest-first for the same reason.
	pushBody(boundedTail(output, deep ? DEEP_OUTPUT_MAX_CHARS : BODY_MAX_CHARS, "overlay output"));
	return rows;
}
