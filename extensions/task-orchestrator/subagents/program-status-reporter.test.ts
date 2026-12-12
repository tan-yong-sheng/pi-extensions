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
		const rep = new ProgramStatusReporter({ write, isTTY: false, env: {} });
		// The reporter starts disabled, so nothing is written, but the
		// baseline must still be taken: a run that finished before the
		// session began is history and must not flash when the reporter
		// turns on later.
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
		rep.setInteractive(true);
		rep.sync([{ numericId: 42, state: "done", result: "success" }]);
		expect(written.length).toBe(0);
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
