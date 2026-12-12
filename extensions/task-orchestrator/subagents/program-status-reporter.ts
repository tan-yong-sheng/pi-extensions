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

/** How many records the reporter keeps at once. The daemon keeps finished
 * tasks in its list for a long time, so the number of ids this reporter
 * has seen is NOT bounded by the snapshot: it grows with every run the
 * session starts. The window is therefore bounded on its own, and the
 * ids that fall out of it are remembered in `reported` (below) so their
 * outcome is not flashed a second time. */
const MAX_RECORDS = 64;

/** How many finished runs the reporter remembers as "outcome already
 * shown". This is what survives the eviction of a record: a run whose
 * record was dropped is still known to have reported already, so the
 * next poll does not write its outcome again. Bounded for the same
 * reason as `MAX_RECORDS`. */
const MAX_REPORTED = 64;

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

/** Where one record is in its life. The four states are the whole
 * lifecycle of a run's row, so one map entry answers every question the
 * reporter has about it. */
type RecordState =
	/** A row is on the terminal and shows the run as going. */
	| "live"
	/** The outcome was written and the row is still on the terminal. */
	| "flashed"
	/** The outcome row was lost to a wipe and has to be written again. */
	| "restore"
	/** The row was cleared on purpose; the terminal has no row for it. */
	| "cleared";

type RecordEntry = {
	state: RecordState;
	/** The report this id last wrote. "" means nothing is on screen. */
	report: string;
	/** Whether the terminal holds a row for this id right now. A wipe
	 * clears this for every entry, which is what makes the next sync
	 * restore the rows that were on screen. */
	onScreen: boolean;
};

export class ProgramStatusReporter {
	private readonly write: (data: string) => void;
	private readonly isTTY: boolean;
	private readonly env: Record<string, string | undefined>;
	/** One entry per record id this reporter has written. The entry IS the
	 * state: it replaces the separate `sent` / `flashed` / `retired` /
	 * `seenLive` sets, which had to be kept in sync with each other and
	 * grew by a separate copy of the same ids. */
	private readonly records = new Map<string, RecordEntry>();
	/** The ids whose outcome was already written. Holds the runs whose
	 * record was evicted from `records`, so the eviction does not turn
	 * into a second flash. Bounded: the oldest entry is dropped first. */
	private readonly reported = new Set<string>();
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
		const presentIds = new Set<string>();
		const finishedIds = new Set<string>();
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
			const state = programStatusStateOf(task);
			const title = task.agent ? `subagent ${task.agent}` : "subagent";
			const report = formatProgramStatus({ state, id, title, msg: programStatusMessage(task, state) });
			const entry = this.records.get(id);
			if (!finished) {
				// A run this process sees going. A run that comes back with
				// the same id (the daemon reuses numbers) starts a fresh row:
				// its previous lifecycle must not suppress the new one.
				// The "outcome already shown" memory is dropped for the
				// same reason: a run that is going again is a new run.
				this.reported.delete(id);
				if (!entry || entry.state !== "live") {
					this.records.set(id, { state: "live", report: "", onScreen: false });
				}
				const live = this.records.get(id);
				if (live === undefined) continue;
				if (live.onScreen && live.report === report) continue;
				// The write comes FIRST: if it throws, the entry still says
				// "nothing on screen", so the next poll writes the row again.
				// The other way round the reporter would believe a row it
				// never managed to write, and the run would have no row at
				// all.
				this.write(report);
				live.report = report;
				live.onScreen = true;
				continue;
			}
			if (entry === undefined) {
				// Never seen by this reporter. If it was already finished in
				// the FIRST snapshot it is history from a previous session:
				// no row and no flash. Otherwise it finished between two
				// polls (a fast failure, a spawn error) and its outcome is
				// worth reporting.
				if (this.historyIds.has(id)) continue;
				// The record was evicted after its outcome was shown. The
				// outcome does not go on screen a second time.
				if (this.reported.has(id)) {
					this.records.set(id, { state: "cleared", report: "", onScreen: false });
					continue;
				}
				this.write(report);
				this.records.set(id, { state: "flashed", report, onScreen: true });
				continue;
			}
			switch (entry.state) {
				case "live":
				case "restore":
					// The outcome row: flash it once. `restore` means the row
					// was lost to a wipe, so it is written again. The write
					// comes first for the same reason as above: a failed
					// write leaves the entry unchanged, so the next poll
					// tries again.
					this.write(report);
					entry.state = "flashed";
					entry.report = report;
					entry.onScreen = true;
					break;
				case "flashed":
					// The outcome was shown; the row leaves the list now. The
					// clear is written before the entry is updated: if it
					// throws, the terminal still has the row and the entry
					// still says so, so the next poll clears it again.
					this.write(formatProgramStatus({ state: "clear", id }));
					entry.state = "cleared";
					entry.report = "";
					entry.onScreen = false;
					this.rememberReported(id);
					break;
				case "cleared":
					// The terminal has no row for this run any more, and the
					// outcome was already shown. A wipe has nothing to
					// restore, so nothing is written.
					break;
			}
		}
		// A run that left the snapshot: its row is stale, so clear it. The
		// entry is dropped too — the daemon no longer knows the run, and
		// the entry is what would stop a later appearance from being
		// reported.
		for (const [id, entry] of [...this.records]) {
			if (presentIds.has(id)) continue;
			if (entry.onScreen) {
				this.write(formatProgramStatus({ state: "clear", id }));
			}
			this.records.delete(id);
		}
		this.capRecords(presentIds);
	}

	/** Keep the memory of this reporter bounded. The daemon keeps finished
	 * tasks in its list, so the number of ids seen during a session grows
	 * with every run it starts; without a window the reporter would grow
	 * with it.
	 *
	 * The oldest record is evicted first, and a run whose outcome was
	 * already shown goes into `reported` so its outcome is not flashed a
	 * second time. A row that is still on the terminal is cleared before
	 * its entry is dropped: the entry is the only thing that remembers the
	 * row exists, so dropping it without a clear would leave the row in the
	 * terminal's status list for good. A run that is still going is
	 * evicted last, and needs no clear: the next poll finds the task
	 * running with no entry and writes its row again.
	 */
	private capRecords(presentIds: Set<string>): void {
		// Four passes, oldest first within each, so the window is enforced
		// without a rotation loop. The cheapest eviction comes first: a
		// record the snapshot no longer knows is pure garbage, a cleared
		// row is already off the terminal, a flashed row costs one clear,
		// and a running row costs a rewrite on the next poll.
		const passes: ((id: string, entry: RecordEntry) => boolean)[] = [
			(id) => !presentIds.has(id),
			(_id, entry) => entry.state === "cleared",
			(_id, entry) => entry.state === "flashed" || entry.state === "restore",
			(_id, entry) => entry.state === "live",
		];
		for (const matches of passes) {
			for (const [id, entry] of [...this.records]) {
				if (this.records.size <= MAX_RECORDS) return;
				if (!matches(id, entry)) continue;
				this.records.delete(id);
				if (entry.state !== "live") {
					// The outcome was already shown, so the next poll must
					// not show it again.
					this.rememberReported(id);
				}
				// A row that is still on the terminal is cleared before its
				// entry is dropped: this entry is the only memory of the row,
				// and dropping it silently would leave a row that nothing can
				// ever clear (the run leaves the snapshot later and its entry
				// is already gone). A running run writes its row again on the
				// next poll if it is still going.
				if (entry.onScreen) this.write(formatProgramStatus({ state: "clear", id }));
			}
		}
		while (this.reported.size > MAX_REPORTED) {
			const oldest = this.reported.values().next();
			if (oldest.done) break;
			this.reported.delete(oldest.value);
		}
	}

	/** Remember that a run's outcome was already shown, keeping the set
	 * within its window. */
	private rememberReported(id: string): void {
		this.reported.delete(id);
		this.reported.add(id);
	}

	/** Forget every record this reporter believes it sent.
	 *
	 * The terminal owns the records, not this process: a TUI restart
	 * (the external editor does `stop()` then `start()`) drops them, and
	 * the cached reports would make the next poll believe they are still
	 * on screen. Forgetting the cache makes the next sync write every
	 * record again.
	 *
	 * Only the rows that were on screen are forgotten: a run whose row was
	 * already cleared has nothing to restore, and a run whose outcome was
	 * on screen is marked `restore` so it is written again once. */
	invalidate(): void {
		for (const entry of this.records.values()) {
			entry.onScreen = false;
			entry.report = "";
			if (entry.state === "flashed") entry.state = "restore";
			if (entry.state === "live") entry.state = "live";
		}
	}

	/** Re-send every record. Pi clears the whole OSC 7501 record set when
	 * the terminal is suspended (Ctrl+Z) and re-reports only its own root
	 * record on resume, so the child records have to be sent again. */
	resend(): void {
		if (!this.enabled) return;
		for (const entry of this.records.values()) {
			if (entry.onScreen && entry.report !== "") this.write(entry.report);
		}
	}

	/** Clear every record this reporter owns. Used when the session ends:
	 * the terminal keeps the records otherwise, and the runtime that
	 * replaces this one cannot clear them. */
	clearAll(): void {
		if (!this.enabled) return;
		for (const [id, entry] of [...this.records]) {
			if (!entry.onScreen) continue;
			this.write(formatProgramStatus({ state: "clear", id }));
			entry.onScreen = false;
			entry.report = "";
		}
	}
}
