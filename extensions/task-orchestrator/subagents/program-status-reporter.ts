// program-status-reporter.ts — keeps the OSC 7501 child records in step
// with the daemon snapshot.
//
// The encoder lives in program-status.ts (pure bytes). This module owns
// the SIDE of the protocol: which records exist, what each one says, and
// which differences are written to the terminal.
//
// One record per background subagent run, addressed `subagents/<run>`.
// The parent Pi session owns the root record. The children live under
// their own segment, but that prefix is GROUPING, not protection: the
// protocol gives records a parent-child relation by `/`, and a clear
// removes the addressed record and everything beneath it. Pi's own root
// report carries no id, so its clear removes every record on the
// terminal, children included. The host compensates by rewriting the
// records when it sees that sequence.
//
// A record is recomputed from the snapshot on every sync and only the
// DIFFERENCE is written: a poll every few seconds must not rewrite the
// same bytes. A record whose task left the snapshot is cleared, so a
// finished run does not linger in the terminal's status list.
//
// Terminal writes go to stdout. The sequences are zero-width, so they do
// not disturb the TUI grid; a terminal that does not know OSC 7501
// ignores them entirely, which is why this path needs no client-specific
// code (no Herdr socket API).

import { formatProgramStatus, programStatusId, type ProgramStatusState } from "./program-status.ts";
import { isStoppedResult } from "../model/task-state.ts";

/** How many finished runs the reporter remembers as "already reported".
 * A run is reported once and then leaves the list; the memory of that is
 * only needed to keep the next poll from reporting it again, so a small
 * window is enough. */
const MAX_FLASHED = 64;

/** What the reporter needs to know about one subagent task. The caller
 * owns the daemon shape; this module never reads the daemon. */
export type ProgramStatusTask = {
	/** Daemon numeric id — identifies the run within the session. */
	numericId: number;
	/** Agent name, when the task is a subagent dispatch. */
	agent?: string;
	/** Daemon state word: running / queued / stashed / paused / done. */
	state: string;
	/** Done result: "success", "failed(1)", "stopped", ... */
	result?: string;
	/** Exit code, when the daemon reports one. */
	exitCode?: number;
};

export type ProgramStatusReporterOptions = {
	/** Where the escape sequences go. Defaults to stdout. */
	write?: (data: string) => void;
	/** Only a real terminal shows these. Defaults to stdout's TTY flag. */
	isTTY?: boolean;
	env?: Record<string, string | undefined>;
};

export function programStatusStateOf(task: ProgramStatusTask): ProgramStatusState {
	switch (task.state) {
		case "running":
		case "queued":
		case "stashed":
			// The state stays `working` for all three: the protocol's
			// `blocked` means "cannot continue until the USER does
			// something", and a queued run waits on a daemon slot, not on
			// the user. The message carries the difference.
			return "working";
		case "paused":
			return "idle";
		case "done": {
			const result = (task.result ?? "").toLowerCase();
			if (result === "success") return "done";
			// A stopped run is not a failure: it was cancelled on purpose.
			// The canonical list lives in the model, so this extension and
			// the task list cannot disagree about what "stopped" means.
			if (isStoppedResult(result)) return "idle";
			// A missing result is NOT a success. The daemon can report a
			// finished task without one, and the task list treats that as a
			// failure (`isFailedTask`), so this must not read as success
			// here either.
			if (result === "") return "error";
			return "error";
		}
		default:
			return "idle";
	}
}

/** The one-line message shown for the record. Never carries prompt text
 * or model output: those are shown outside the terminal grid. */
export function programStatusMessage(task: ProgramStatusTask, state: ProgramStatusState): string {
	switch (state) {
		case "working":
			// Only a running task is "Running". A queued or stashed one
			// waits for a daemon slot, and saying "Running" for it would
			// tell the user a subagent is busy when it has not started.
			if (task.state === "queued") return "Queued";
			if (task.state === "stashed") return "Stashed";
			return "Running";
		case "blocked":
			// Only the protocol's own user-blocked case reaches here.
			return "Waiting for a reply";
		case "done":
			return "Finished";
		case "error":
			return task.exitCode === undefined ? "Failed" : `Failed (exit ${task.exitCode})`;
		case "idle":
			return task.state === "paused" ? "Paused" : "Stopped";
		case "clear":
			return "";
	}
}

export class ProgramStatusReporter {
	private readonly write: (data: string) => void;
	private readonly isTTY: boolean;
	private readonly env: Record<string, string | undefined>;
	/** Last report written per record id, so only differences go out. */
	private readonly sent = new Map<string, string>();
	/** Runs whose final report has been written. The next sync clears the
	 * record: a finished run flashes its outcome, then leaves the list. */
	private readonly flashed = new Set<string>();
	/** Runs whose record has been CLEARED after the flash. The terminal
	 * does not have these rows any more, so a later wipe does not lose
	 * anything: there is nothing to restore. */
	private readonly retired = new Set<string>();
	/** Runs this process has seen RUNNING. Kept apart from `sent`,
	 * because `invalidate` clears `sent` (the terminal lost the records)
	 * and a run that was running at that moment must still report its
	 * outcome when it finishes. */
	private readonly seenLive = new Set<string>();
	/** The ids that were ALREADY FINISHED in the first snapshot of this
	 * process. Those are runs from a previous session: no row and no
	 * flash. A run that finished between two polls was NOT in this set
	 * (it was still running, or absent) and its outcome is worth
	 * reporting. */
	private historyIds: Set<string> | undefined;

	constructor(options: ProgramStatusReporterOptions = {}) {
		this.write = options.write ?? ((data: string) => { process.stdout.write(data); });
		this.isTTY = options.isTTY ?? process.stdout.isTTY === true;
		this.env = options.env ?? process.env;
	}

	/** The session is not in an interactive terminal (rpc / json / print
	 * modes): the records would land in a machine-readable stream. */
	private interactive = true;

	/** Turn reporting on or off for this session. */
	setInteractive(interactive: boolean): void {
		this.interactive = interactive;
	}

	/** Reporting is opt-out and only on a real terminal: `PI_PROGRAM_STATUS=0`
	 * turns it off, the way it turns Pi's own root report off. */
	get enabled(): boolean {
		if (!this.interactive) return false;
		if (this.env.PI_PROGRAM_STATUS === "0") return false;
		return this.isTTY;
	}

	/** Recompute every child record from the snapshot and write the
	 * differences. `tasks` are the subagent tasks of the current session.
	 *
	 * A finished run is reported once and then cleared: the snapshot keeps
	 * finished daemon tasks for a long time, and one record per finished
	 * run would fill the terminal's status list with history. */
	sync(tasks: readonly ProgramStatusTask[]): void {
		const liveIds = new Set<string>();
		const finishedIds = new Set<string>();
		const presentIds = new Set<string>();
		for (const task of tasks) {
			const id = programStatusId(String(task.numericId));
			if (id === undefined) continue;
			presentIds.add(id);
			if (task.state === "done") finishedIds.add(id);
		}
		// The first snapshot is the baseline: whatever was finished by then
		// belongs to a previous session. The baseline is taken even while
		// the reporter is disabled, so a reporter that starts disabled (a
		// non-terminal, or the interactive mode turned on later) still
		// knows which runs were already finished when the session began.
		if (this.historyIds === undefined) this.historyIds = finishedIds;
		if (!this.enabled) return;
		for (const task of tasks) {
			const id = programStatusId(String(task.numericId));
			if (id === undefined) continue;
			const finished = task.state === "done";
			if (finished) {
				// Already flashed. The record is still on the terminal only
				// while `sent` holds it: the sweep clears it right after.
				// A wipe in between empties `sent`, and then the outcome
				// row is gone from the terminal for good, so it is written
				// again. A run that was already RETIRED (cleared) is not
				// written again: the terminal has no row for it.
				if (this.flashed.has(id)) {
					if (this.retired.has(id) || this.sent.has(id)) continue;
				}
				// Finished before this process ever saw it running, and
				// finished by the time of the first snapshot: history from a
				// previous session. No row and no flash.
				if (!this.seenLive.has(id) && this.historyIds.has(id)) continue;
				// Otherwise it finished between two polls (a fast failure,
				// a spawn error) and its outcome is worth reporting.
			} else {
				// Running (or queued): this process has seen it live. A new
				// run with the same number may report its outcome again.
				this.flashed.delete(id);
				this.seenLive.add(id);
			}
			liveIds.add(id);
			const state = programStatusStateOf(task);
			const title = task.agent ? `subagent ${task.agent}` : "subagent";
			const report = formatProgramStatus({ state, id, title, msg: programStatusMessage(task, state) });
			if (this.sent.get(id) === report) continue;
			this.sent.set(id, report);
			if (finished) this.flashed.add(id);
			this.write(report);
		}
		// Records whose task left the snapshot or finished: clear them, so
		// the terminal does not keep a stale entry. `clear` removes the
		// record and its descendants — the children are siblings, so one
		// clear is enough.
		for (const id of [...this.sent.keys()]) {
			if (liveIds.has(id)) continue;
			this.sent.delete(id);
			// The record is cleared, so the terminal has no row for it any
			// more. A later wipe has nothing to restore.
			this.retired.add(id);
			this.write(formatProgramStatus({ state: "clear", id }));
		}
		// `flashed` remembers which runs already reported their outcome, so
		// a finished run is not reported twice. It grows by one entry per
		// finished run, so it is capped; the oldest entries go first. A run
		// that is STILL in the snapshot keeps its mark: dropping it would
		// make the next poll report the same finished run again.
		this.capSeen(this.flashed, presentIds);
		// `seenLive` grows by one entry per run the process watched. Only
		// the recent ones can still be reported, so the window is capped.
		// A run that is still live keeps its mark for the same reason: the
		// mark is what tells a finish from history.
		this.capSeen(this.seenLive, presentIds);
		// `retired` grows the same way. A retired run that is still in the
		// snapshot keeps its mark for the same reason as the other two: the
		// mark is what stops its outcome from flashing again.
		this.capSeen(this.retired, presentIds);
	}

	/** Drop the oldest entries of `marks` until the set is within the
	 * window. An entry whose id is still in `presentIds` is kept: it
	 * belongs to a run the snapshot still knows about, and dropping it
	 * would make the next poll treat that run as never seen. */
	private capSeen(marks: Set<string>, presentIds: Set<string>): void {
		if (marks.size <= MAX_FLASHED) return;
		for (const id of marks) {
			if (marks.size <= MAX_FLASHED) break;
			if (presentIds.has(id)) continue;
			marks.delete(id);
		}
	}

	/** Forget every record this reporter believes it sent.
	 *
	 * The terminal owns the records, not this process: a TUI restart
	 * (the external editor does `stop()` then `start()`) drops them, and
	 * the cached reports would make the next poll believe they are still
	 * on screen. Forgetting the cache makes the next sync write every
	 * record again.
	 */
	invalidate(): void {
		this.sent.clear();
	}

	/** Re-send every record. Pi clears the whole OSC 7501 record set when
	 * the terminal is suspended (Ctrl+Z) and re-reports only its own root
	 * record on resume, so the child records have to be sent again. */
	resend(): void {
		if (!this.enabled) return;
		for (const report of this.sent.values()) this.write(report);
	}

	/** Clear every record this reporter owns. Used when the session ends:
	 * the terminal keeps the records otherwise, and the runtime that
	 * replaces this one cannot clear them. */
	clearAll(): void {
		if (!this.enabled) return;
		for (const id of [...this.sent.keys()]) {
			this.write(formatProgramStatus({ state: "clear", id }));
		}
		this.sent.clear();
	}
}
