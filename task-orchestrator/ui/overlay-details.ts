import type { Theme } from "@earendil-works/pi-coding-agent";
import { boundedText } from "../../lib/output-limits.ts";
import { extractSubagentFinalOutput, SUBAGENT_RESULT_MAX_CHARS } from "../delivery/subagent-output.ts";
import { taskMetadata } from "../model/task-label.ts";
import { formatDuration, isStoppedResult, taskActivity, taskState, taskTiming, type PueueTask } from "../model/task-state.ts";
import { findWorktreeRecord } from "./worktree-record.ts";
import { fitBody, fitField, type OverlayTextMetrics } from "./overlay-layout.ts";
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
 * Output/Recent-Logs split.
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
};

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
	// state keeps the live RECENT LOGS tail. Failures stay raw — the
	// diagnostic lives in the log, not the shaped success view.
	const finishedOk = status.state === "done" && status.result === "success";
	rows.push("");
	rows.push(` ${theme.fg("accent", finishedOk ? "Output" : "Recent Logs")}`);
	if (pendingReason) rows.push(` ${theme.fg("dim", `(${pendingReason})`)}`);
	else if (loading) rows.push(` ${theme.fg("dim", "Loading output...")}`);
	else if (!output) rows.push(` ${theme.fg("dim", "No output yet")}`);
	else {
		let body = output;
		if (finishedOk && meta.subagentAgent) {
			const extracted = extractSubagentFinalOutput(output);
			if (extracted) body = extracted;
			else rows.push(` ${theme.fg("dim", "(no final result found — showing raw log)")}`);
		}
		// Byte bound first, then the seam (strips escapes, paints columns).
		const limit = finishedOk && meta.subagentAgent ? SUBAGENT_RESULT_MAX_CHARS : 4_000;
		for (const line of fitBody(boundedText(body, limit, "overlay output"), width, metrics)) rows.push(line);
	}
	return rows;
}
