import type { Theme } from "@earendil-works/pi-coding-agent";
import { isFailedTask, isStoppedResult, taskState, taskTiming, type PueueTask } from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";
import type { BulkRestartMode } from "../backend/task-backend.ts";
import type { Modal } from "./overlay-modal.ts";

/** Pre-start state? queued / stashed never ran — no log exists.
 * Paused counts only when it never started: a paused task that ran
 * already accumulated output, which the log call must still load
 * (OCR medium — paused-hides-output). */
export function preStartReason(task: PueueTask): string | null {
	const state = taskState(task).state;
	if (state === "queued") {
		const deps = taskMetadata(task).chainAfter ?? [];
		if (deps.length > 0) return `Queued — waiting on ${deps.map((id) => `#${id}`).join(", ")}`;
		return "Queued — waiting for a slot";
	}
	if (state === "stashed") {
		// A delayed stash's trigger time is the `Starts` field in Details;
		// this line only explains why no output exists yet. A plain
		// `--stashed` hold keeps its actionable "no timer" cue.
		return taskTiming(task).scheduledAt ? "not started yet" : "no timer — start it manually";
	}
	if (state === "paused" && !taskTiming(task).startedAt) return "Paused — not started yet";
	return null;
}

/** Bulk offer for id: `failed` when a failed link sits downstream
 * (red chain — the must-exist case), else `all` when any
 * restartable (done, incl. stopped) link sits downstream (green
 * re-run). Null when nothing downstream is restartable.
 * Stopped counts as restartable here (re-runnable), though never
 * as failed (failure semantics stay in isFailedTask). */
export function downstreamOffer(tasks: PueueTask[], id: number): BulkRestartMode | null {
	// chains++: downstream = reverse chainAfter scan over session
	// tasks (local helper — overlay-layout chain fns no longer
	// imported). BFS from id through links gated on it.
	const depsOf = (t: PueueTask): number[] => taskMetadata(t).chainAfter ?? [];
	const byId = new Map(tasks.map((t) => [t.id, t]));
	const seen = new Set<number>([id]);
	const downs = (cur: number): number[] =>
		tasks.filter((t) => depsOf(t).includes(cur)).map((t) => t.id).sort((a, b) => a - b);
	const queue = downs(id);
	let sawRestartable = false;
	while (queue.length > 0) {
		const cur = queue.shift()!;
		if (seen.has(cur)) continue;
		seen.add(cur);
		const found = byId.get(cur);
		if (found) {
			const st = taskState(found);
			if (st.state === "done") {
				if (isFailedTask(found)) return "failed";
				sawRestartable = true;
			}
		}
		queue.push(...downs(cur));
	}
	return sawRestartable ? "all" : null;
}

/** The prompt line for the armed modal. Extracted from `render` so the
 * banner text and the keys `modalKey` accepts are read together: the hint
 * names exactly the keys that resolve to a non-`swallow` intent. */
export function modalBanner(
	modal: Modal,
	theme: Theme,
	tasks: PueueTask[],
	finishedCount: (successfulOnly: boolean) => number,
): string {
	const hint = (value: string) => theme.fg("dim", value);
	if (modal.kind === "clear") {
		// The prompt names BOTH scopes with their own counts. A single total
		// misdescribed the `f` action whenever failures or stopped tasks were
		// present, so a user could confirm a scope they had not read.
		const all = finishedCount(false);
		const successful = finishedCount(true);
		return ` ${theme.fg("warning", theme.bold(`Clear finished? `))}`
			+ hint(`c = all ${all} · f = successful only ${successful} · esc = cancel`);
	}
	if (modal.kind === "stop") {
		return ` ${theme.fg("warning", theme.bold(`Stop #${modal.taskId}? `))}` + hint("k/y = stop · x = silent kill · esc = cancel");
	}
	const target = tasks.find((t) => t.id === modal.taskId);
	const failed = target ? isFailedTask(target) : true;
	const stopped = target ? isStoppedResult(taskState(target).result) : false;
	const offer = modal.bulkOffer;
	const offerBulk = offer !== null;
	const downCount = offerBulk && target
		? tasks.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(target.id)).length
		: 0;
	const bulkCopy = offer === "failed"
		? " + failed downstream (upstream-first)"
		: offer === "all"
		? ` + downstream (${downCount} link${downCount === 1 ? "" : "s"}, logs overwritten)`
		: "";
	const title = stopped
		? `Re-run stopped #${modal.taskId}${bulkCopy}? `
		: failed
		? `Restart #${modal.taskId}${bulkCopy}? `
		: `Re-run successful #${modal.taskId}${bulkCopy}? `;
	return ` ${theme.fg("warning", theme.bold(title))}` +
		hint(offerBulk ? "r/y = single · b = + downstream · esc = cancel" : "r/y = restart (log overwritten) · esc = cancel");
}
