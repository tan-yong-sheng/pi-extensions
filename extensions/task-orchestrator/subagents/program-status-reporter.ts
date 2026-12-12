// program-status-reporter.ts — keeps the OSC 7501 child records in step
// with the daemon snapshot.
//
// The encoder lives in program-status.ts (pure bytes). This module owns
// the SIDE of the protocol: which records exist, what each one says, and
// which differences are written to the terminal.
//
// One record per background subagent run, addressed `subagents/<run>`.
// The parent Pi session owns the root record, so the children live under
// their own segment and are never touched by the parent's own reports.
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
			return "working";
		case "paused":
			return "idle";
		case "done": {
			const result = (task.result ?? "success").toLowerCase();
			if (result === "success") return "done";
			// A stopped run is not a failure: it was cancelled on purpose.
			// The canonical list lives in the model, so this extension and
			// the task list cannot disagree about what "stopped" means.
			if (isStoppedResult(result)) return "idle";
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
			return "Running";
		case "blocked":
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
		if (!this.enabled) return;
		const liveIds = new Set<string>();
		for (const task of tasks) {
			const id = programStatusId(String(task.numericId));
			const finished = task.state === "done";
			if (finished) {
				// Never seen live in this process (history from before this
				// session): no row and no flash.
				if (!this.sent.has(id)) continue;
				// Already flashed: left out of liveIds so the sweep clears it.
				if (this.flashed.has(id)) continue;
			} else {
				this.flashed.delete(id);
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
			this.write(formatProgramStatus({ state: "clear", id }));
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
