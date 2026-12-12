// program-status-host.test.ts — the mapping from a daemon snapshot to the
// tasks the reporter wants.

import { describe, expect, test } from "bun:test";
import { bindProgramStatus, clearProgramStatus, isTerminalRecordWipe, programStatusReporter, programStatusTasks, syncProgramStatus } from "./program-status-host.ts";

const SUBAGENT_LABEL = "pi-session:s1;completion:follow-up;subagent:scout";
const SHELL_LABEL = "pi-session:s1;completion:follow-up";

describe("program status tasks", () => {
	test("a subagent task becomes a report task", () => {
		const tasks = programStatusTasks([{ id: 7, status: { Running: {} }, label: SUBAGENT_LABEL }]);
		expect(tasks).toEqual([{ numericId: 7, agent: "scout", state: "running" }]);
	});

	test("a shell task is not a program", () => {
		expect(programStatusTasks([{ id: 7, status: { Running: {} }, label: SHELL_LABEL }])).toEqual([]);
	});

	test("a done task carries its result", () => {
		const tasks = programStatusTasks([{ id: 8, status: { Done: { result: "Success" } }, label: SUBAGENT_LABEL }]);
		expect(tasks[0]).toMatchObject({ state: "done", result: "success" });
	});

	test("a failed task carries its result", () => {
		const tasks = programStatusTasks([{ id: 9, status: { Done: { result: "Failed(1)" } }, label: SUBAGENT_LABEL }]);
		expect(tasks[0]).toMatchObject({ state: "done", result: "failed(1)" });
	});

	test("an object result carries the exit code", () => {
		const tasks = programStatusTasks([
			{ id: 10, status: { Done: { result: { Failed: { exit_code: 1 } } } }, label: SUBAGENT_LABEL },
		]);
		expect(tasks[0]).toMatchObject({ state: "done", result: "failed", exitCode: 1 });
	});
});

describe("terminal record wipe detection", () => {
	test("a repeated bind keeps one stdout wrapper", () => {
		const original = process.stdout.write;
		try {
			bindProgramStatus(true);
			const once = process.stdout.write;
			expect(once).not.toBe(original);
			bindProgramStatus(true);
			expect(process.stdout.write).toBe(once);
		} finally {
			// Unbind before restoring stdout: clearProgramStatus drops the
			// SIGCONT listener and disables the reporter, and the watch state
			// on globalThis must go too or the next bind would skip
			// reinstalling the wrapper this test just removed.
			clearProgramStatus();
			process.stdout.write = original;
			delete (globalThis as Record<symbol, unknown>)[Symbol.for("task-orchestrator.osc7501-stdout-watch")];
		}
	});

	test("Pi's no-id clear of the whole record set is a wipe", () => {
		expect(isTerminalRecordWipe("\x1b]7501;state=clear\x1b\\")).toBe(true);
	});

	test("a clear of one child record is not a wipe", () => {
		expect(isTerminalRecordWipe("\x1b]7501;state=clear:id=subagents%2F7\x1b\\")).toBe(false);
	});

	test("a no-id report is not a wipe", () => {
		expect(isTerminalRecordWipe("\x1b]7501;state=working:app=pi\x1b\\")).toBe(false);
	});
});

describe("the host always syncs", () => {
	test("the snapshot reaches the reporter even when reporting is off", () => {
		const original = process.stdout.write;
		try {
			// The host always syncs; the reporter decides whether to write.
			// If the host skipped the sync, a run that had already finished
			// would flash as new once the interactive mode turned on, because
			// the reporter would latch its history baseline late.
			bindProgramStatus(true);
			syncProgramStatus([{ id: 11, status: { Running: {} }, label: SUBAGENT_LABEL }]);
			bindProgramStatus(false);
			syncProgramStatus([{ id: 12, status: { Running: {} }, label: SUBAGENT_LABEL }]);
			// The mapped snapshot is kept where the wipe handler can reach
			// it, so the second sync (the one with reporting off) is
			// observable: it reached the reporter.
			const watch = (globalThis as Record<symbol, { tasks?: unknown[] }>)[Symbol.for("task-orchestrator.osc7501-stdout-watch")];
			expect(watch?.tasks).toEqual([{ numericId: 12, agent: "scout", state: "running" }]);
		} finally {
			clearProgramStatus();
			process.stdout.write = original;
			delete (globalThis as Record<symbol, unknown>)[Symbol.for("task-orchestrator.osc7501-stdout-watch")];
		}
	});

	test("a new session does not flash the previous session's finished runs", () => {
		// Session 1 starts with nothing finished, so its history baseline is
		// empty. Session 2 starts while the daemon still lists session 1's
		// finished run: that run is history for session 2 and must not
		// flash. Without a reset the reporter keeps session 1's EMPTY
		// baseline, so the finished run looks new.
		const original = process.stdout.write;
		const writes: string[] = [];
		process.stdout.write = ((chunk: unknown) => {
			writes.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		// `bun test` has no TTY, so the write path is off unless asked for.
		programStatusReporter.setIsTTY(true);
		try {
			bindProgramStatus(true, "s1");
			syncProgramStatus([{ id: 8, status: { Running: {} }, label: SUBAGENT_LABEL }]);
			syncProgramStatus([{ id: 8, status: { Done: { result: "Success" } }, label: SUBAGENT_LABEL }]);
			// `/new`: same process, new session id. The bind drops session
			// 1's records and history baseline before the first sync.
			bindProgramStatus(true, "s2");
			writes.length = 0;
			syncProgramStatus([{ id: 7, status: { Done: { result: "Success" } }, label: SUBAGENT_LABEL }]);
			expect(writes.join("")).not.toContain("state=done");
		} finally {
			clearProgramStatus();
			programStatusReporter.setIsTTY(false);
			process.stdout.write = original;
			delete (globalThis as Record<symbol, unknown>)[Symbol.for("task-orchestrator.osc7501-stdout-watch")];
		}
	});

	test("ending the session empties the snapshot the wipe handler restores", () => {
		// clearProgramStatus is the only thing that runs between one session
		// and the next. If it left watch.tasks populated, a TUI stop in the
		// new session would restore the OLD session's subagent rows.
		const original = process.stdout.write;
		const key = Symbol.for("task-orchestrator.osc7501-stdout-watch");
		try {
			bindProgramStatus(true);
			syncProgramStatus([{ id: 11, status: { Running: {} }, label: SUBAGENT_LABEL }]);
			clearProgramStatus();
			const watch = (globalThis as Record<symbol, { tasks?: unknown[] }>)[key];
			expect(watch?.tasks).toEqual([]);
		} finally {
			clearProgramStatus();
			process.stdout.write = original;
			delete (globalThis as Record<symbol, unknown>)[key];
		}
	});
});
