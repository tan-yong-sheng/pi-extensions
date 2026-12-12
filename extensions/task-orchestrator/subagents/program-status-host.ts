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

/** Report the subagent runs of a daemon snapshot. */
export function syncProgramStatus(tasks: readonly PueueTask[]): void {
	reporter.sync(programStatusTasks(tasks));
}

/** Re-send the records after a suspend. A suspended terminal drops the
 * whole OSC 7501 record set, and the runtime that replaces this one
 * cannot restore it. POSIX only — Windows has no suspend signal. */
function onSigcont(): void {
	reporter.resend();
}

/** Bind the reporter to this session: the mode decides whether there is a
 * terminal at all, and the resume handler re-sends the records. */
export function bindProgramStatus(interactive: boolean): void {
	reporter.setInteractive(interactive);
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
}
