// program-status-host.ts — the host side of the OSC 7501 child records.
//
// program-status.ts encodes the bytes and program-status-reporter.ts
// decides which records exist. This module owns the WIRING: one reporter
// for the process, the mapping from a daemon snapshot to the tasks the
// reporter wants, and the lifecycle calls (sync, clear, re-send).
//
// It lives here rather than in index.ts for one reason: index.ts is
// already over the repository's file-size limit, and a module that only
// exists to keep it from growing further is not a real seam. The
// snapshot shape it reads is the one model/task-state.ts produces, so
// the mapping belongs next to the reporter it feeds.

import { taskState, type PueueTask } from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";
import { ProgramStatusReporter, type ProgramStatusTask } from "./program-status-reporter.ts";

/** One reporter per process: it holds the last report written per record
 * so only differences go to the terminal. */
const reporter = new ProgramStatusReporter();

/** The session the records belong to. A `/new` reuses this process and
 * this extension, so a change here means the previous session's records
 * and wipe-restore list are not this session's. */
let boundSessionId: string | undefined;

/** The reporter this host reports through. Exported so a test can drive
 * the write path, which `bun test` (no TTY) otherwise never reaches. */
export const programStatusReporter = reporter;

/** Pi's TUI owns the root record AND the terminal lifecycle. When the TUI
 * stops — external editor, dialog, suspend — ProcessTerminal.stop() writes
 * ONE no-id `state=clear`, which the protocol reads as "remove every
 * record on this terminal": the child records included. Nothing in the
 * extension API reports that stop, and the reporter's difference cache
 * would then suppress every re-send forever. The wipe is therefore
 * observed where it is written: on stdout. Every record this reporter
 * writes carries an `id=`, so its own writes never match. */
const ROOT_RECORD_CLEAR = "\x1b]7501;state=clear\x1b\\";

/** True when `data` holds Pi's no-id clear of the whole record set. */
export function isTerminalRecordWipe(data: string): boolean {
	return data.includes(ROOT_RECORD_CLEAR);
}

/** What the installed wrapper needs to stay correct across /reload,
 * which re-evaluates this module in the same process: the reporter it
 * invalidates must be the CURRENT module's, and the snapshot it re-sends
 * must be the current session's. */
type TerminalWatch = { reporter: ProgramStatusReporter; tasks: ProgramStatusTask[] };

const WATCH_KEY = Symbol.for("task-orchestrator.osc7501-stdout-watch");

function watchState(): TerminalWatch | undefined {
	// The key survives /reload, so the value may predate this module's shape.
	const value = (globalThis as Record<symbol, unknown>)[WATCH_KEY] as Partial<TerminalWatch> | undefined;
	if (!value || typeof value.reporter !== "object" || typeof value.reporter?.sync !== "function") return undefined;
	if (!Array.isArray(value.tasks)) value.tasks = [];
	return value as TerminalWatch;
}

/** Patch stdout once per process so a TUI stop re-sends the records: the
 * stop clears the whole set and no poll is running while an editor owns
 * the terminal. Idempotent across /reload: the existing wrapper is kept
 * and re-pointed at the new reporter's state. */
function watchTerminalRecords(): void {
	const existing = watchState();
	if (existing) {
		existing.reporter = reporter;
		return;
	}
	const watch: TerminalWatch = { reporter, tasks: [] };
	try {
		const original = process.stdout.write;
		process.stdout.write = function (this: NodeJS.WriteStream, ...args: unknown[]) {
			const chunk = args[0];
			const forwarded = (original as (...a: unknown[]) => boolean).apply(process.stdout, args);
			if (typeof chunk === "string" && isTerminalRecordWipe(chunk)) {
				// The set is gone: forget the cache and write it again, because
				// the footer poll may be idle and nothing else would restore it.
				// Forwarded first: the clear would wipe a record written before it.
				watch.reporter.invalidate();
				// The restore path, not a fresh look at the daemon: it must
				// not latch the history baseline.
				watch.reporter.sync(watch.tasks, { keepBaseline: true });
			}
			return forwarded;
		} as typeof process.stdout.write;
		(globalThis as Record<symbol, unknown>)[WATCH_KEY] = watch;
	} catch {
		// A runtime that refuses the patch loses the re-send, not the reports.
	}
}

/** The subagent tasks of a snapshot, in the shape the reporter wants.
 * Shell tasks are excluded: the protocol describes programs, and only the
 * subagent runs are this extension's programs. */
export function programStatusTasks(tasks: readonly PueueTask[]): ProgramStatusTask[] {
	const out: ProgramStatusTask[] = [];
	for (const task of tasks) {
		const meta = taskMetadata(task);
		if (!meta.subagentAgent) continue;
		const status = taskState(task);
		out.push({
			numericId: task.id,
			agent: meta.subagentAgent,
			state: status.state,
			...(status.result === undefined ? {} : { result: status.result }),
			...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
		});
	}
	return out;
}

/** Report the subagent runs of a daemon snapshot. The mapped list is also
 * kept where the wipe handler can reach it, so a cleared set is restored
 * without waiting for the next poll. */
export function syncProgramStatus(tasks: readonly PueueTask[]): void {
	const mapped = programStatusTasks(tasks);
	const watch = watchState();
	if (watch) watch.tasks = mapped;
	reporter.sync(mapped);
}

/** Re-send the records after a suspend. A suspended terminal drops the
 * whole OSC 7501 record set, and the runtime that replaces this one
 * cannot restore it. POSIX only — Windows has no suspend signal. */
function onSigcont(): void {
	reporter.resend();
}

/** Bind the reporter to this session: the mode decides whether there is a
 * terminal at all, and the resume handler re-sends the records. A new
 * session id drops the previous session's state first, whether or not
 * session_shutdown ran (`/new` may not fire it). */
export function bindProgramStatus(interactive: boolean, sessionId?: string | null): void {
	const id = sessionId ?? undefined;
	if (id !== undefined && boundSessionId !== undefined && boundSessionId !== id) clearProgramStatus();
	if (id !== undefined) boundSessionId = id;
	reporter.setInteractive(interactive);
	if (interactive) watchTerminalRecords();
	if (process.platform === "win32") return;
	if (process.listeners("SIGCONT").includes(onSigcont)) return;
	process.on("SIGCONT", onSigcont);
}

/** Unbind the resume handler and clear every record. The records live in
 * the terminal, not in this process: the runtime that replaces this one
 * cannot clear them. */
export function clearProgramStatus(): void {
	process.removeListener("SIGCONT", onSigcont);
	reporter.clearAll();
	// The session is over: a later TUI stop must not resurrect its records,
	// and the next session must not inherit its runs as history.
	reporter.setInteractive(false);
	reporter.reset();
	const watch = watchState();
	if (watch) watch.tasks = [];
}
