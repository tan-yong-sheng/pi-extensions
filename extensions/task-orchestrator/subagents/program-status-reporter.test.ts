// program-status-reporter.test.ts — which records exist, and which
// differences are written.

import { describe, expect, test } from "bun:test";
import { ProgramStatusReporter, programStatusMessage, programStatusStateOf } from "./program-status-reporter.ts";

function collector() {
	const written: string[] = [];
	return { written, write: (data: string) => { written.push(data); } };
}

function reporter(written: string[], env: Record<string, string | undefined> = {}) {
	return new ProgramStatusReporter({ write: (data) => { written.push(data); }, isTTY: true, env });
}

describe("program status reporter", () => {
	test("state follows the daemon state", () => {
		expect(programStatusStateOf({ numericId: 1, state: "running" })).toBe("working");
		expect(programStatusStateOf({ numericId: 1, state: "queued" })).toBe("working");
		expect(programStatusStateOf({ numericId: 1, state: "paused" })).toBe("idle");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "success" })).toBe("done");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "failed(1)", exitCode: 1 })).toBe("error");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "killed" })).toBe("idle");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "cancelled" })).toBe("idle");
	});

	test("messages never carry prompt text", () => {
		expect(programStatusMessage({ numericId: 1, state: "running" }, "working")).toBe("Running");
		expect(programStatusMessage({ numericId: 1, state: "done", result: "failed(1)", exitCode: 1 }, "error")).toBe("Failed (exit 1)");
	});

	test("a running task gets one record", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, agent: "scout", state: "running" }]);
		expect(written.length).toBe(1);
		expect(written[0]).toContain("state=working");
		expect(written[0]).toContain("id=subagents/42");
		expect(written[0]).toContain("app=pi-bg-tasks");
	});

	test("an unchanged snapshot writes nothing", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		const task = { numericId: 42, agent: "scout", state: "running" };
		rep.sync([task]);
		rep.sync([task]);
		expect(written.length).toBe(1);
	});

	test("a state change is written", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(2);
		expect(written[1]).toContain("state=done");
	});

	test("a finished run reports once, then leaves the list", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		const done = { numericId: 42, state: "done", result: "success" } as const;
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(1);
		rep.sync([done]);
		expect(written.length).toBe(2);
		rep.sync([done]);
		expect(written.length).toBe(3);
		rep.sync([done]);
		expect(written.length).toBe(3);
		expect(written[0]).toContain("state=working");
		expect(written[1]).toContain("state=done");
		expect(written[2]).toContain("state=clear");
	});

	test("a run finished before this process saw it is not reported", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
	});

	test("a killed run reports once, then leaves the list", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "killed" }]);
		rep.sync([{ numericId: 42, state: "done", result: "killed" }]);
		expect(written.length).toBe(3);
		expect(written[1]).toContain("state=idle");
		expect(written[2]).toContain("state=clear");
	});

	test("a restarted run reports again", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.map((w) => w.includes("state=") ? w.slice(w.indexOf("state="), w.indexOf(":id=")) : w)).toEqual([
			"state=working", "state=done", "state=clear", "state=working", "state=done",
		]);
	});

	test("a task that left the snapshot is cleared", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([]);
		expect(written.length).toBe(2);
		expect(written[1]).toContain("state=clear");
		expect(written[1]).toContain("id=subagents/42");
	});

	test("PI_PROGRAM_STATUS=0 turns reporting off", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: { PI_PROGRAM_STATUS: "0" } });
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(0);
	});

	test("a non-terminal writes nothing", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: false, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(0);
	});

	test("a reporter that starts disabled still takes the history baseline", () => {
		const { written, write } = collector();
		// A real terminal, but the reporter is switched off before the
		// first sync: nothing is written, but the baseline must still be
		// taken. A run that finished before the session began is history
		// and must not flash when the reporter turns on later.
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.setInteractive(false);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
		rep.setInteractive(true);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
	});

	test("a queued or stashed run is not labelled Running", () => {
		expect(programStatusMessage({ numericId: 1, state: "queued" }, "working")).toBe("Queued");
		expect(programStatusMessage({ numericId: 1, state: "stashed" }, "working")).toBe("Stashed");
		expect(programStatusMessage({ numericId: 1, state: "running" }, "working")).toBe("Running");
		// The protocol STATE stays `working` for all three: `blocked`
		// means "waiting on the user", and a queued run waits on a daemon
		// slot, not on the user.
		expect(programStatusStateOf({ numericId: 1, state: "queued" })).toBe("working");
		expect(programStatusStateOf({ numericId: 1, state: "stashed" })).toBe("working");
		expect(programStatusStateOf({ numericId: 1, state: "running" })).toBe("working");
	});

	test("a finished run without a result is not a success", () => {
		// The daemon can report a finished task with no result. The task
		// list treats that as a failure (`isFailedTask`), so the record
		// must not read as a success either.
		expect(programStatusStateOf({ numericId: 1, state: "done" })).toBe("error");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "success" })).toBe("done");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "killed" })).toBe("idle");
		expect(programStatusStateOf({ numericId: 1, state: "done", result: "failed" })).toBe("error");
	});

	test("a wipe during the flash window loses no outcome row", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		const done = { numericId: 42, state: "done", result: "success" } as const;
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([done]);
		expect(written.length).toBe(2);
		// The terminal is wiped BEFORE the sweep cleared the row: the
		// terminal loses the outcome row, so the reporter must write it
		// again.
		rep.invalidate();
		rep.sync([done]);
		const doneRows = written.filter((w) => /:id=subagents\/42:/.test(w) && w.includes("state=done"));
		expect(doneRows.length).toBe(2);
	});

	test("a retired run is not written again after a wipe", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		const done = { numericId: 42, state: "done", result: "success" } as const;
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([done]);
		// The next poll clears the row: the terminal has no row for it
		// any more, so a later wipe has nothing to restore.
		rep.sync([done]);
		rep.invalidate();
		rep.sync([done]);
		const doneRows = written.filter((w) => /:id=subagents\/42:/.test(w) && w.includes("state=done"));
		expect(doneRows.length).toBe(1);
	});

	test("a finished run keeps its mark when the window overflows", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		// Run 1 finishes first, so it is the OLDEST entry of the mark
		// sets. The window then overflows with later runs, and the cap has
		// to skip run 1 because the snapshot still knows about it.
		rep.sync([{ numericId: 1, state: "running" }]);
		rep.sync([{ numericId: 1, state: "done", result: "success" }]);
		for (let i = 2; i <= 90; i++) {
			rep.sync([{ numericId: 1, state: "done", result: "success" }, { numericId: i, state: "running" }]);
			rep.sync([{ numericId: 1, state: "done", result: "success" }, { numericId: i, state: "done", result: "success" }]);
		}
		const doneReports = written.filter((w) => /:id=subagents\/1:/.test(w) && w.includes("state=done"));
		expect(doneReports.length).toBe(1);
	});

	test("a restarted run with the same id reports its new outcome", () => {
		// The daemon reuses numeric ids. A run that finished, had its row
		// cleared, and then comes back under the same id is a NEW run: its
		// outcome must be reported, not suppressed by the old run's mark.
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		// The next poll clears the row.
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		// The id comes back, running.
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		const doneRows = written.filter((w) => /:id=subagents\/42:/.test(w) && w.includes("state=done"));
		expect(doneRows.length).toBe(2);
	});

	test("a restarted run reports its outcome after a wipe", () => {
		// The same restart, but the terminal is wiped in between: the wipe
		// must not leave the old run's mark behind and swallow the new
		// run's outcome.
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		rep.invalidate();
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		const doneRows = written.filter((w) => /:id=subagents\/42:/.test(w) && w.includes("state=done"));
		expect(doneRows.length).toBe(2);
	});

	test("the reporter's memory stays bounded over many runs", () => {
		// The daemon keeps finished tasks in its list, so the number of ids
		// the reporter has seen grows with every run. The memory of the
		// reporter must not.
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		for (let i = 1; i <= 300; i++) {
			rep.sync([{ numericId: i, state: "running" }]);
			rep.sync([{ numericId: i, state: "done", result: "success" }]);
		}
		const doneRows = written.filter((w) => w.includes("state=done"));
		// Every run reported its outcome exactly once.
		expect(doneRows.length).toBe(300);
		// The internal state is bounded: the reporter does not grow with
		// the number of runs.
		const size = (rep as unknown as { records: Map<string, unknown>; reported: Set<string> });
		expect(size.records.size).toBeLessThanOrEqual(64);
		expect(size.reported.size).toBeLessThanOrEqual(64);
	});

	test("an evicted run does not report its outcome twice", () => {
		// A run whose record was evicted from the window still has to be
		// known as "outcome already shown", or the next poll would flash it
		// a second time.
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 1, state: "running" }]);
		rep.sync([{ numericId: 1, state: "done", result: "success" }]);
		// The window overflows with later runs.
		for (let i = 2; i <= 90; i++) {
			rep.sync([{ numericId: 1, state: "done", result: "success" }, { numericId: i, state: "running" }]);
			rep.sync([{ numericId: 1, state: "done", result: "success" }, { numericId: i, state: "done", result: "success" }]);
		}
		const doneRows = written.filter((w) => /:id=subagents\/1:/.test(w) && w.includes("state=done"));
		expect(doneRows.length).toBe(1);
	});

	test("a write that throws is retried on the next poll", () => {
		// A failing write must not leave the reporter believing the row is
		// on screen: the next poll has to write it again.
		const written: string[] = [];
		let fail = true;
		const rep = new ProgramStatusReporter({
			write: (data: string) => {
				if (fail) throw new Error("terminal gone");
				written.push(data);
			},
			isTTY: true,
			env: {},
		});
		expect(() => rep.sync([{ numericId: 42, state: "running" }])).toThrow();
		// The terminal comes back.
		fail = false;
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.filter((w) => w.includes("id=subagents/42:")).length).toBe(1);
	});

	test("a clear that throws is retried on the next poll", () => {
		// Same for the clear: if it fails, the terminal still has the row,
		// so the reporter has to try again.
		const written: string[] = [];
		let failClear = false;
		const rep = new ProgramStatusReporter({
			write: (data: string) => {
				if (failClear && data.includes("state=clear")) throw new Error("terminal gone");
				written.push(data);
			},
			isTTY: true,
			env: {},
		});
		const done = { numericId: 42, state: "done", result: "success" } as const;
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.sync([done]);
		failClear = true;
		expect(() => rep.sync([done])).toThrow();
		failClear = false;
		rep.sync([done]);
		const clears = written.filter((w) => w.includes("id=subagents/42") && w.includes("state=clear"));
		expect(clears.length).toBe(1);
	});

	test("an evicted on-screen row is cleared, not leaked", () => {
		// The daemon keeps finished tasks, so a run whose outcome is on the
		// terminal can fall out of the window. Its entry is the only memory
		// that the row exists, so it has to be cleared before the entry is
		// dropped — otherwise nothing can ever clear it again.
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		// Run 1 finishes and its outcome row stays on screen (the sweep that
		// would clear it never runs, because the task is still in the
		// snapshot as done).
		rep.sync([{ numericId: 1, state: "running" }]);
		rep.sync([{ numericId: 1, state: "done", result: "success" }]);
		// The window overflows with later runs, all still in the snapshot.
		const snapshot: { numericId: number; state: "running" }[] = [];
		for (let n = 2; n <= 90; n++) snapshot.push({ numericId: n, state: "running" });
		rep.sync([{ numericId: 1, state: "done", result: "success" }, ...snapshot]);
		// Run 1's row was cleared when its entry was evicted.
		const clears = written.filter((w) => /state=clear:id=subagents\/1\u001b/.test(w));
		expect(clears.length).toBe(1);
	});

	test("leaving the interactive mode stops the reports", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(1);
		rep.setInteractive(false);
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(1);
		rep.setInteractive(true);
		rep.sync([{ numericId: 42, state: "running" }]);
		// The record is unchanged, so it is not written twice.
		expect(written.length).toBe(1);
	});

	test("a run that finished between two polls is reported", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		// The first snapshot does not have the run at all: it started and
		// finished between the two polls, so the outcome must show.
		rep.sync([{ numericId: 1, state: "running" }]);
		rep.sync([
			{ numericId: 1, state: "running" },
			{ numericId: 2, state: "done", result: "success" },
		]);
		expect(written.length).toBe(2);
		expect(written[1]).toContain("state=done");
		expect(written[1]).toContain("subagents/2");
	});

	test("a run that finished before the first poll is history", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
	});

	test("a run seen running before the wipe still reports its outcome", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		// The terminal lost the records (the TUI restarted): the reporter
		// forgets them, but the run was seen live and must still report.
		rep.invalidate();
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(2);
		expect(written[1]).toContain("state=done");
	});

	test("clearAll clears every record", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 1, state: "running" }, { numericId: 2, state: "running" }]);
		rep.clearAll();
		expect(written.length).toBe(4);
		expect(written[2]).toContain("state=clear");
		expect(written[3]).toContain("state=clear");
	});

	test("resend repeats the records after a suspend", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.resend();
		expect(written.length).toBe(2);
		expect(written[1]).toBe(written[0]);
	});

	test("invalidate makes the next sync re-write every record", () => {
		const { written, write } = collector();
		const rep = new ProgramStatusReporter({ write, isTTY: true, env: {} });
		rep.sync([{ numericId: 42, state: "running" }]);
		rep.invalidate();
		rep.sync([{ numericId: 42, state: "running" }]);
		expect(written.length).toBe(2);
		expect(written[1]).toBe(written[0]);
	});
});
