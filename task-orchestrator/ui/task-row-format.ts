import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	formatAge,
	formatDuration,
	isStoppedResult,
	taskState,
	taskTiming,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";
import { fitRow, type OverlayTextMetrics } from "./overlay-layout.ts";

/**
 * Row formatters: how one task is painted as text.
 *
 * Why this module exists: these eleven functions were interleaved with the
 * `TaskInspector` class in a 1,400-line file, so "what does a row say?" could
 * not be read or changed without scrolling past the overlay's state machine.
 * None of them touch inspector state or the daemon — they are pure functions
 * of a `PueueTask` (plus, for two of them, a width and a theme).
 *
 * Callers learn: `statusPresentation`, `timeText`, `commandFor` and friends
 * turn a task into the strings a row is made of. What stays inside: the icon
 * vocabulary, the scheduling countdown ladder, the wall-clock date rules, and
 * the wake wording. Because the module is pure, these are testable directly;
 * the golden-frame pin in `overlay-frame.pin.test.ts` is the integration net.
 *
 * The extraction changed `shortPath`, `timeText`, and `scheduleCountdown`:
 * paths now use the fitting seam, row times accept an injected clock, and the
 * countdown has a width-bounded coarse form. Other functions moved unchanged.
 */

export type StatusColor = "success" | "accent" | "warning" | "error" | "muted";
export type StatusPresentation = { icon: string; label: string; color: StatusColor };

export function agentThinkingSuffix(meta: { subagentThinking?: string }): string {
	return meta.subagentThinking ? ` (${meta.subagentThinking})` : "";
}
/** The command as the daemon holds it. Deliberately un-truncated: fitting is
 * the renderer's job (grill Q2), so the width budget lives in one place.
 *
 * This previously sliced long commands to 80 chars + "..." here, which is how a
 * wrap-capable field ended up wrapping an already-truncated string. The slice
 * was also a raw JS index, not `visibleWidth`: a 72-code-unit CJK command
 * measures 132 columns and `.slice(0, 80)` returned it whole, 52 columns over
 * budget. */
export function commandFor(task: PueueTask): string {
	const meta = taskMetadata(task);
	if (meta.subagentAgent) {
		const modelSuffix = meta.subagentModel ? ` · ${meta.subagentModel}` : "";
		return `subagent ${meta.subagentAgent}${modelSuffix}${agentThinkingSuffix(meta)}`;
	}
	return String(task.original_command ?? task.command ?? "");
}

/** Display transform only: `~` for $HOME, else the last 3 segments. The final
 * column clamp is a fitting concern, so it delegates to the seam (grill Q11) —
 * which is also what makes it newline-safe. */
export function shortPath(value: unknown, availableWidth: number, metrics: OverlayTextMetrics): string {
	// The fallback is clamped like any other value: "Unknown directory" is 17
	// columns, which overflows a narrow Details pane if returned bare.
	if (typeof value !== "string" || !value) return fitRow("Unknown directory", availableWidth, metrics);
	const home = process.env.HOME || process.env.USERPROFILE;
	const display = home && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))
		? `~${value.slice(home.length)}`
		: value;
	if (metrics.visibleWidth(display) <= availableWidth) return display;
	const parts = display.split(/[\\/]/).filter(Boolean);
	const tail = parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : `…${display.slice(-Math.max(0, availableWidth - 1))}`;
	return fitRow(tail || display, availableWidth, metrics);
}



export function statusPresentation(task: PueueTask): StatusPresentation {
	const status = taskState(task);
	if (status.state === "running") return { icon: "●", label: "Running", color: "accent" };
	if (status.state === "paused") return { icon: "Ⅱ", label: "Paused", color: "warning" };
	if (status.state === "queued") return { icon: "◷", label: "Queued", color: "warning" };
	if (status.state === "stashed") {
		// A `--delay` stash carries an `enqueue_at`; a plain `--stashed` is an
		// indefinite hold. Both are pre-start, but only the timed one can
		// promise a start time, so they must not share the word "Queued".
		if (taskTiming(task).scheduledAt) return { icon: "◷", label: "Scheduled", color: "warning" };
		return { icon: "⏸", label: "Stashed", color: "warning" };
	}
	if (status.state === "done") {
		if (isStoppedResult(status.result)) {
			return { icon: "■", label: "Stopped", color: "muted" };
		}
		if (status.result === "success") return { icon: "✓", label: "Completed", color: "success" };
		return { icon: "✗", label: "Failed", color: "error" };
	}
	return { icon: "?", label: "Unknown", color: "muted" };
}

export function statusText(task: PueueTask): string {
	const presentation = statusPresentation(task);
	return `${presentation.icon} ${presentation.label}`;
}

export function timeText(task: PueueTask, nowIso?: string): string {
	const status = taskState(task);
	const timing = taskTiming(task);
	const parsedNow = nowIso === undefined ? Date.now() : Date.parse(nowIso);
	const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
	if (status.state === "stashed" && timing.scheduledAt) {
		const countdown = scheduleCountdown(timing.scheduledAt, true, () => nowMs);
		if (countdown) return countdown;
	}
	if (timing.startedAt && (status.state !== "done" || timing.finishedAt)) {
		const duration = formatDuration(timing.startedAt, timing.finishedAt, nowMs);
		if (duration) return duration;
	}
	const age = formatAge(timing.createdAt, nowMs);
	return age ? `${age} ago` : "";
}

/** Countdown to a delayed stash's `enqueue_at`: "in 41m". Past-due or
 * clock-skewed stamps read "starting…", never "in 0s"; a missing/invalid
 * stamp returns undefined so the row falls back to created-age.
 *
 * `coarse` bounds the result to the row's 9-column time budget — Details
 * keeps the precise form. Seconds appear only in the last minute, and the
 * lower unit is dropped once the leading value needs two digits, so the
 * longest form is "in 9h 59m" (9). Widening past that shifts the command
 * column, so `renderRow`'s hard-coded 9 depends on this bound.
 *
 * `now` defaults to `Date.now` but can be overridden for testing. */
export function scheduleCountdown(scheduledAt: string | undefined, coarse = false, now: () => number = Date.now): string | undefined {
	if (typeof scheduledAt !== "string") return undefined;
	const atMs = Date.parse(scheduledAt);
	if (!Number.isFinite(atMs)) return undefined;
	// Under a second out reads as starting: `formatDuration` floors, so a
	// 1–999 ms gap would otherwise print the forbidden "in 0s".
	const nowMs = now();
	const seconds = Math.floor((atMs - nowMs) / 1000);
	if (seconds < 1) return "starting…";
	if (!coarse) {
		const duration = formatDuration(new Date(nowMs).toISOString(), scheduledAt);
		return duration ? `in ${duration}` : "starting…";
	}
	if (seconds < 60) return `in ${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `in ${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 > 0 && hours < 10 ? `in ${hours}h ${minutes % 60}m` : `in ${hours}h`;
	const days = Math.floor(hours / 24);
	// The row hard-codes 9 columns for this field, so the form must stay under
	// it even for an absurd `--delay`: a 5-digit day count would push the
	// command column right. Past 99 days the exact number stops being useful
	// anyway, so it saturates.
	if (days > 99) return "in 99d+";
	return hours % 24 > 0 && days < 10 ? `in ${days}d ${hours % 24}h` : `in ${days}d`;
}

/** Date-aware local wall clock for a Starts/Ended stamp, so a bare
 * "21:20" is never ambiguous across midnight: today, `tomorrow`/`yesterday`,
 * a weekday inside the week, else `Apr 1 18:30`. */
export function formatWallClock(stamp: string, nowMs: number): string | undefined {
	const at = new Date(stamp);
	if (!Number.isFinite(at.getTime())) return undefined;
	const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	// Count calendar days, not elapsed ms: a 23h/25h DST day would skew an
	// elapsed-ms division, while a UTC day index stays exact.
	const dayIndex = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000;
	const days = dayIndex(at) - dayIndex(new Date(nowMs));
	if (days === 0) return time;
	if (days === 1) return `tomorrow ${time}`;
	if (days === -1) return `yesterday ${time}`;
	if (days > 1 && days < 7) return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getDay()]} ${time}`;
	return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][at.getMonth()]} ${at.getDate()} ${time}`;
}

export function completionText(task: PueueTask): string {
	const completion = taskMetadata(task).onCompletion;
	// Legacy `hold` (decode-only, U6) displays as silent: it behaves silent.
	if (completion === "silent" || completion === "hold") return "No notification";
	if (completion === "notify") return "Notify me";
	return "Continue automatically";
}

/** Details wake line: will this task reply back into the terminal
 * session? follow-up wakes a turn, notify shows a terminal note only,
 * silent stays quiet (still inspectable via status/log). Legacy `hold`
 * behaves silent. Lives in Details next to Completion — not in list
 * rows, where it would eat command columns at narrow widths. */
export function wakeText(task: PueueTask, theme: Theme): string {
	const completion = taskMetadata(task).onCompletion;
	if (completion === "silent" || completion === "hold") return theme.fg("muted", "○ silent — never wakes, poll manually");
	if (completion === "notify") return theme.fg("warning", "◐ notify — terminal note only, no turn");
	return theme.fg("success", "● wake — follow-up turn on completion");
}

