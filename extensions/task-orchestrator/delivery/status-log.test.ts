import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	DEEP_READ_LINES,
	MAX_LOG_LINES,
	MAX_WAIT_TIMEOUT_MS,
	WAIT_TIMEOUT_MS,
	buildWaitArgs,
	composeListBody,
	composeStatusTail,
	composeWaitBlock,
	countTailLines,
	listScopeLabel,
	logLinesArg,
	logLinesClampNote,
	logReadShape,
	parseLogLines,
	parseWaitIds,
	parseWaitTimeout,
	splitWaitTargets,
	planWait,
	pausedReason,
	stashedReason,
	unsettleableClause,
	composeNothingToWaitFor,
	composeNotWaitedOn,
	statusTruncationNote,
} from "./status-log.ts";

describe("parseLogLines", () => {
	test("accepts the two legal shapes", () => {
		expect(parseLogLines("all")).toBe("all");
		expect(parseLogLines(1)).toBe(1);
		expect(parseLogLines(200)).toBe(200);
		expect(parseLogLines(10_000)).toBe(10_000);
	});

	test("garbage drops to the default tail (fail-open, like parsePriority)", () => {
		expect(parseLogLines(undefined)).toBeUndefined();
		expect(parseLogLines(null)).toBeUndefined();
		expect(parseLogLines(0)).toBeUndefined();
		expect(parseLogLines(-5)).toBeUndefined();
		expect(parseLogLines(1.5)).toBeUndefined();
		expect(parseLogLines("50")).toBeUndefined();
		expect(parseLogLines(true)).toBeUndefined();
		expect(parseLogLines({ lines: 50 })).toBeUndefined();
	});
});

describe("logLinesArg", () => {
	test("default path is byte-identical to pre-Option-A behavior", () => {
		expect(logLinesArg(undefined, 15)).toBe(15);
		expect(logLinesArg(undefined, 99)).toBe(99);
	});

	test("all maps to DEEP_READ_LINES (200), never --full", () => {
		expect(DEEP_READ_LINES).toBe(200);
		expect(logLinesArg("all", 15)).toBe(200);
	});

	test("an explicit integer passes through", () => {
		expect(logLinesArg(1, 15)).toBe(1);
		expect(logLinesArg(500, 15)).toBe(500);
	});

	test("an explicit integer is clamped to MAX_LOG_LINES (1000)", () => {
		expect(MAX_LOG_LINES).toBe(1000);
		expect(logLinesArg(1000, 15)).toBe(1000); // at the ceiling: exact
		expect(logLinesArg(1001, 15)).toBe(1000);
		expect(logLinesArg(100_000, 15)).toBe(1000);
		expect(logLinesArg(Number.MAX_SAFE_INTEGER, 15)).toBe(1000);
	});

	test("the ceiling never lowers `all` or the default tail", () => {
		expect(logLinesArg("all", 15)).toBe(DEEP_READ_LINES);
		expect(logLinesArg(undefined, 15)).toBe(15);
	});
});

describe("logLinesClampNote", () => {
	test("discloses a clamped request, naming both numbers", () => {
		const note = logLinesClampNote(100_000, 1000);
		expect(note).toContain("Requested 100000");
		expect(note).toContain("1000-line ceiling");
	});

	test("silent when the request was honoured", () => {
		expect(logLinesClampNote(500, 500)).toBeUndefined();
		expect(logLinesClampNote(1000, 1000)).toBeUndefined();
		expect(logLinesClampNote(undefined, 1000)).toBeUndefined();
		expect(logLinesClampNote("all", DEEP_READ_LINES)).toBeUndefined();
	});

	test("fires on a clamped request even when the tail never filled the cap", () => {
		// Disclosure is about the request, not the output: a running task read
		// at a clamped depth must still learn the depth it got.
		expect(logLinesClampNote(5_000, 1000)).toBeDefined();
	});
});

describe("countTailLines", () => {
	test("trailing newline is a terminator, not a line", () => {
		expect(countTailLines("")).toBe(0);
		expect(countTailLines("a")).toBe(1);
		expect(countTailLines("a\nb\n")).toBe(2);
		expect(countTailLines("a\nb")).toBe(2);
		expect(countTailLines("\n")).toBe(1);
	});
});

describe("logReadShape", () => {
	// The capped read is the case that used to report an empty log: runPueue
	// terminates the child at the 8 MB stdout cap, so the partial body arrives
	// under a non-zero (or null) exit and never reached the parser.
	test("a payload under a non-zero exit is undecodable, not empty", () => {
		expect(logReadShape({ code: null, stdout: '{"1":{"output":"partial' })).toBe("undecodable");
		expect(logReadShape({ code: 1, stdout: '{"1":{"output":"partial' })).toBe("undecodable");
		expect(logReadShape({ code: 143, stdout: "x".repeat(1000) })).toBe("undecodable");
	});

	test("a clean read with a payload goes to the parser", () => {
		expect(logReadShape({ code: 0, stdout: '{"1":{"output":"hello"}}' })).toBe("decode-attempt");
	});

	test("nothing to decode stays empty on a clean exit", () => {
		expect(logReadShape({ code: 0, stdout: "" })).toBe("empty");
		expect(logReadShape({ code: 0, stdout: "   \n " })).toBe("empty");
	});

	test("a failed read with blank stdout is undecodable, not empty", () => {
		// Daemon-unreachable lands as code 1 + empty stdout (verified
		// against a real pueue 4.0.4 daemon). Reporting that as `empty`
		// renders "(no output yet)" over a connection failure — the same
		// lie family as the capped-read fix. Exit is checked first.
		expect(logReadShape({ code: 1, stdout: "" })).toBe("undecodable");
		expect(logReadShape({ code: null, stdout: "" })).toBe("undecodable");
	});
});

describe("composeStatusTail", () => {
	test("decodeNote replaces the empty placeholder", () => {
		// A truncated read is not an empty log; saying "no output yet" would be
		// a confident wrong answer about a task that produced megabytes.
		const tail = composeStatusTail(200, "", "log output could not be decoded");
		expect(tail).toContain("log output could not be decoded");
		expect(tail).not.toContain("(no output yet)");
	});

	test("an empty log still reads as empty when nothing failed", () => {
		expect(composeStatusTail(15, "")).toContain("(no output yet)");
	});
	test("header names the cap actually requested", () => {
		expect(composeStatusTail(15, "x\n")).toBe("--- tail (15 lines) ---\nx\n");
		expect(composeStatusTail(200, "x\n")).toBe("--- tail (200 lines) ---\nx\n");
	});

	test("empty output keeps the historical placeholder", () => {
		expect(composeStatusTail(15, "")).toBe("--- tail (15 lines) ---\n(no output yet)");
	});
});

describe("statusTruncationNote (Q-B: terminal only)", () => {
	const base = { cap: 15, fetchedLines: 15, terminal: true };

	test("never fires on a running task — a live tail is not a truncation", () => {
		expect(statusTruncationNote({ ...base, terminal: false })).toBeUndefined();
	});

	test("never fires when the tail did not fill the cap", () => {
		expect(statusTruncationNote({ ...base, fetchedLines: 14 })).toBeUndefined();
	});

	test("default tail that filled the cap points at logLines", () => {
		const note = statusTruncationNote(base);
		expect(note).toContain("showing the last 15 lines");
		expect(note).toContain(`logLines=${DEEP_READ_LINES}`);
		expect(note).toContain("logLines=all");
	});

	test("accepted false positive: an exactly-cap-line terminal log still notes", () => {
		// Recorded decision (plan Q-B): the gate can only be "tail length ===
		// cap"; one wasted call beats bookkeeping on every status call.
		expect(statusTruncationNote(base)).toBeDefined();
	});

	test("an explicit mid-depth read that filled its cap offers the deep read", () => {
		const note = statusTruncationNote({ cap: 50, fetchedLines: 50, terminal: true });
		expect(note).toContain("showing the last 50 lines");
		expect(note).toContain(`logLines=${DEEP_READ_LINES}`);
	});

	test("the deep read itself does not offer something shallower", () => {
		const note = statusTruncationNote({ cap: DEEP_READ_LINES, fetchedLines: DEEP_READ_LINES, terminal: true });
		expect(note).toContain(`showing the last ${DEEP_READ_LINES} lines`);
		expect(note).not.toContain("Deeper read");
	});

	test("a read deeper than the deep read names only its own cap", () => {
		const note = statusTruncationNote({ cap: 500, fetchedLines: 500, terminal: true });
		expect(note).toContain("showing the last 500 lines");
		expect(note).not.toContain("Deeper read");
	});
});

describe("composeListBody (C2-lite)", () => {
	const idle = { sends: 0, confirms: 0, flushes: 0, queued: 0 };
	test("scope labels cover the three scopes", () => {
		expect(listScopeLabel("session")).toBe("current session");
		expect(listScopeLabel("directory")).toBe("current directory");
		expect(listScopeLabel("all")).toBe("all bg-tasks tasks");
	});
	test("empty task list renders the honest empty-state", () => {
		expect(
			composeListBody({ scope: "session", rowLines: [], delivery: idle, receipts: [], dupeSummary: "" }),
		).toBe("No background tasks in the current session.");
	});
	test("assembles rows + ack + receipts", () => {
		const out = composeListBody({
			scope: "all",
			rowLines: ["pueue:1 done", "pueue:2 running"],
			delivery: { sends: 4, confirms: 3, flushes: 2, queued: 1 },
			receipts: [
				{ taskId: "pueue:1", state: "confirmed", hash: "abc" },
				{ taskId: "pueue:2", state: "dropped", reason: "no send path bound" },
			],
			dupeSummary: "multi-run: pueue:2",
		});
		expect(out).toContain("Background tasks (2, all bg-tasks tasks):");
		expect(out).toContain("pending-ack: 1 queued notify(ies) unacked (sent=4 confirmed=3 flushes=2)");
		expect(out).toContain("receipts: pueue:1=confirmed#abc, pueue:2=dropped(no send path bound)");
		expect(out).toContain("multi-run: pueue:2");
	});
	test("stays silent when there is nothing to report", () => {
		const out = composeListBody({
			scope: "directory",
			rowLines: ["pueue:3 queued"],
			delivery: idle,
			receipts: [],
			dupeSummary: "resend-suspect: pueue:9",
		});
		// A dupe summary with no receipts is caller error; the composer
		// must not invent a receipts line for it.
		expect(out).toBe("Background tasks (1, current directory):\npueue:3 queued");
	});
});

describe("action=wait helpers (ticket #9)", () => {
	test("parseWaitIds tokenizes comma/space lists, delimiter-only yields none", () => {
		expect(parseWaitIds("pueue:1, pueue:3")).toEqual(["pueue:1", "pueue:3"]);
		expect(parseWaitIds("1 2")).toEqual(["1", "2"]);
		expect(parseWaitIds("agent://scout")).toEqual(["agent://scout"]);
		expect(parseWaitIds(",")).toEqual([]);
		expect(parseWaitIds(", ,")).toEqual([]);
		expect(parseWaitIds(undefined)).toEqual([]);
		expect(parseWaitIds("")).toEqual([]);
	});

	test("parseWaitTimeout validates seconds, clamps to the ceiling", () => {
		expect(parseWaitTimeout(undefined)).toBeUndefined();
		expect(parseWaitTimeout("60")).toBeUndefined();
		expect(parseWaitTimeout(0)).toBeUndefined();
		expect(parseWaitTimeout(-5)).toBeUndefined();
		expect(parseWaitTimeout(60)).toBe(60_000);
		expect(parseWaitTimeout(3600)).toBe(MAX_WAIT_TIMEOUT_MS);
		expect(WAIT_TIMEOUT_MS).toBe(5 * 60 * 1000);
	});

	test("composeWaitBlock marks settled vs still-running", () => {
		const done = composeWaitBlock({
			displayId: "pueue:1", state: "done", result: "success", exitCode: 0,
			command: "bun test", tail: "--- tail (15 lines) ---\nok",
			settled: true,
		});
		expect(done).toContain("Task pueue:1: done (success), exit 0");
		expect(done).toContain("command: bun test");
		const running = composeWaitBlock({
			displayId: "pueue:3", state: "running",
			tail: "--- tail (15 lines) ---\n(starting)",
			settled: false,
		});
		expect(running).toContain("pueue:3: running (still running — timeout reached)");
	});

	test("buildWaitArgs never pairs -g with scoped ids (pueue resolves group before task_ids)", () => {
		// Regression (2026-10-18): `pueue wait -q -g <group> <id>` waits for the
		// WHOLE group. pueue's selection_from_params resolves `group` before
		// `task_ids`, so -g silently discards the caller's ids. A wait that names
		// its ids must therefore carry ids alone.
		const one = buildWaitArgs({ targets: [454], groups: ["pi-bg-tasks-s-abc"], groupScoped: false });
		expect(one).toEqual(["wait", "-q", "454"]);
		expect(one).not.toContain("-g");

		const many = buildWaitArgs({ targets: [454, 455], groups: ["pi-bg-tasks-s-abc"], groupScoped: false });
		expect(many).toEqual(["wait", "-q", "454", "455"]);
	});

	test("buildWaitArgs keeps -g for a whole-group wait, single group only", () => {
		// Group scope needs a genuinely unscoped call. The call site itself is
		// outside this seam — see status-log.ts.
		const oneGroup = buildWaitArgs({ targets: [454, 455], groups: ["pi-bg-tasks-s-abc"], groupScoped: true });
		expect(oneGroup).toEqual(["wait", "-q", "-g", "pi-bg-tasks-s-abc", "454", "455"]);

		const twoGroups = buildWaitArgs({ targets: [454, 500], groups: ["g-a", "g-b"], groupScoped: true });
		expect(twoGroups).toEqual(["wait", "-q", "454", "500"]);
	});

	test("splitWaitTargets drops Stashed targets, which pueue wait never settles", () => {
		// Regression: `pueue wait` returns only once every target is done, so a
		// `delay:` stash holds the wait until its `enqueue_at` — past the caller's
		// timeout in the common case.
		const states = new Map<number, string>([[9, "stashed"], [10, "done"], [11, "queued"], [12, "running"]]);
		const split = splitWaitTargets([9, 10, 11, 12], (id) => states.get(id) ?? "unknown");
		expect(split.waitable).toEqual([10, 11, 12]);
		expect(split.stashed).toEqual([9]);
	});

	test("splitWaitTargets drops Paused targets, which pueue wait never settles", () => {
		// Regression (#41): a Paused task is equally not-done, so a wait that includes
		// one burns the caller's whole timeout. Measured on a real daemon: task
		// Running -> Paused, then `timeout 6 pueue wait -q <id>` -> rc=124 at 6007ms.
		const states = new Map<number, string>([
			[9, "stashed"],
			[10, "done"],
			[11, "queued"],
			[12, "running"],
			[13, "paused"],
		]);
		const split = splitWaitTargets([9, 10, 11, 12, 13], (id) => states.get(id) ?? "unknown");
		expect(split.waitable).toEqual([10, 11, 12]);
		expect(split.stashed).toEqual([9]);
		expect(split.paused).toEqual([13]);
	});

	test("splitWaitTargets keeps Queued and Locked waitable", () => {
		// Queued will run, and Locked is dependency-transient, so both settle. The
		// classification is not "not-done = skip", and this pins that line.
		const states = new Map<number, string>([[20, "queued"], [21, "locked"]]);
		const split = splitWaitTargets([20, 21], (id) => states.get(id) ?? "unknown");
		expect(split.waitable).toEqual([20, 21]);
		expect(split.paused).toEqual([]);
	});

	test("planWait reports paused and stashed separately", () => {
		// The two get different sentences: a stash waits for a human `enqueue`, a
		// pause will continue once resumed. Collapsing them would misdescribe one.
		const states = new Map<number, string>([[9, "stashed"], [10, "done"], [13, "paused"]]);
		const plan = planWait({
			targets: [9, 10, 13],
			explicitIds: true,
			scopeIsSession: true,
			isolatedGroup: undefined,
			states,
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set<string>(),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.ids).toEqual([10]);
		expect(plan.paused).toEqual([13]);
		expect(plan.stashed).toEqual([9]);
	});

	test("planWait with only paused targets reports nothing to wait for", () => {
		const plan = planWait({
			targets: [13],
			explicitIds: true,
			scopeIsSession: true,
			isolatedGroup: undefined,
			states: new Map([[13, "paused"]]),
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set<string>(),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("nothing-to-wait-for");
		if (plan.kind !== "nothing-to-wait-for") return;
		expect(plan.paused).toEqual([13]);
	});

	test("the paused and stashed reasons say resume vs enqueue, and never merge", () => {
		// #41: the two states need different words. A stash waits for a human
		// `enqueue`; a pause continues once resumed. One merged sentence would give
		// half the callers the wrong remedy.
		expect(pausedReason()).toContain("resume");
		expect(pausedReason()).not.toContain("enqueued");
		expect(stashedReason()).toContain("enqueued");
		expect(stashedReason()).not.toContain("resume");
		// #29's `delay:` distinction must survive: a plain stash never self-enqueues.
		expect(stashedReason()).toContain("`delay:`");
	});

	test("unsettleableClause renders each id with the state it is in", () => {
		expect(unsettleableClause({ paused: [], stashed: [] })).toBe("");
		expect(unsettleableClause({ paused: [13], stashed: [] })).toBe("13 is paused");
		expect(unsettleableClause({ paused: [13, 14], stashed: [] })).toBe("13, 14 are paused");
		expect(unsettleableClause({ paused: [], stashed: [9] })).toBe("9 is stashed");
		// One clause for both states would say that every id is in both of them.
		expect(unsettleableClause({ paused: [13], stashed: [9] })).toBe("13 is paused and 9 is stashed");
	});

	test("the composed lines name each id once, with the pueue: prefix", () => {
		// Regression (review round 1): the real output was
		//   "Not waited on: 13, 9 - 13 is paused ..."
		// - ids repeated, and the `pueue:` prefix gone, though the issue's acceptance
		// asks for `pueue:N is paused`. Pinning the COMPOSED string is the point: the
		// bug lived in the assembly, not in any one helper.
		const display = (id: number) => `pueue:${id}`;
		const nothing = composeNothingToWaitFor({ paused: [13], stashed: [] }, display);
		expect(nothing).toContain("Nothing to wait for: pueue:13 is paused.");
		expect(nothing.match(/pueue:13/g)?.length).toBe(1);

		const notWaited = composeNotWaitedOn({ paused: [13], stashed: [9] }, display);
		expect(notWaited).toContain("Not waited on: pueue:13 is paused and pueue:9 is stashed");
		expect(notWaited.match(/pueue:13/g)?.length).toBe(1);
		expect(notWaited.match(/pueue:9/g)?.length).toBe(1);
	});

	test("the composed Not-waited-on line carries the stashed reason, not just the ids", () => {
		// Round 6 gap, mutation-proven: deleting the stashed reason from
		// `composeNotWaitedOn` left every test green, because the composed-line test
		// above only sent a mixed set — where the paused reason alone still satisfied
		// `toContain`. That is the round-1 bug class (composition silently losing
		// content), so it needs its own pin: a STASHED-ONLY skip, whose reason is the
		// only thing the line can say.
		const display = (id: number) => `pueue:${id}`;
		const stashedOnly = composeNotWaitedOn({ paused: [], stashed: [9] }, display);
		expect(stashedOnly).toContain("pueue:9");
		expect(stashedOnly).toContain("`delay:`");
		expect(stashedOnly).toContain("enqueued");
		expect(stashedOnly).not.toContain("resume");
	});

	test("the composed Not-waited-on line is empty when nothing was skipped", () => {
		expect(composeNotWaitedOn({ paused: [], stashed: [] })).toBe("");
	});

	test("the clause names each id once, with the state it is in", () => {
		// Regression (review round 1): the helpers took a display function and emitted
		// their own id list, so the real line read "Not waited on: 13, 9 - 13 is
		// paused ..." - ids repeated AND the `pueue:` prefix lost, which the issue's
		// acceptance asks for ("pueue:N is paused"). The clause now carries the ids
		// and the caller does not, so each id is named exactly once, with the state
		// that id is in.
		const clause = unsettleableClause({ paused: [13], stashed: [] }, (id) => `pueue:${id}`);
		expect(clause).toBe("pueue:13 is paused");
		expect(clause.match(/pueue:13/g)?.length).toBe(1);
	});

	test("an explicit-id wait never gets -g, even with nothing else to drop", () => {
		// Regression (review): rewriting `buildWaitArgs` to take `groupScoped` moved the
		// "never pair -g with explicit ids" policy into `planWait`, and no test pinned it
		// — every other explicitIds:true case also dropped -g for a stashed/paused
		// reason, so deleting `!input.explicitIds` would have broken nothing. `-g`
		// discards explicit ids and waits for the whole group
		// (pueue v4.0.4 `selection_from_params`), so this is the case that matters.
		const plan = planWait({
			targets: [10],
			explicitIds: true,
			scopeIsSession: true,
			isolatedGroup: undefined,
			states: new Map([[10, "running"]]),
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set<string>(),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).toEqual(["wait", "-q", "10"]);
		expect(plan.args).not.toContain("-g");
	});

	test("groupScoped drops -g when the GROUP holds a paused task", () => {
		// `-g` selects every task in the group, so a paused task outside the caller's
		// scope would be re-admitted by the flag and hold the wait.
		const plan = planWait({
			targets: [10],
			explicitIds: false,
			scopeIsSession: true,
			isolatedGroup: "pi-bg-tasks",
			states: new Map([[10, "done"]]),
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set<string>(),
			pausedGroups: new Set(["pi-bg-tasks"]),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).toEqual(["wait", "-q", "10"]);
	});

	test("splitWaitTargets keeps unrecognized states waitable (fail-open)", () => {
		const split = splitWaitTargets([7], () => "mystery");
		expect(split.waitable).toEqual([7]);
		expect(split.stashed).toEqual([]);
	});

	test("splitWaitTargets can leave nothing to wait for", () => {
		const split = splitWaitTargets([9, 14], () => "stashed");
		expect(split.waitable).toEqual([]);
		expect(split.stashed).toEqual([9, 14]);
	});

	// The composition, not just the helpers: hand-rolling it at the call site is
	// what let a stashed sibling hold the wait, and the handler has no unit-test
	// entry point of its own.
	test("planWait drops -g once a stashed target leaves the wait scope", () => {
		const states = new Map<number, string>([[9, "stashed"], [10, "done"]]);
		const plan = planWait({
			targets: [9, 10],
			explicitIds: false,
			scopeIsSession: true,
			isolatedGroup: "pi-bg-tasks",
			states,
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set(["pi-bg-tasks"]),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).toEqual(["wait", "-q", "10"]);
		expect(plan.stashed).toEqual([9]);
	});

	// `-g` resolves to the whole group, so the scope's own stashed set is not
	// enough: a stashed task the scope filtered out comes back through the flag.
	test("planWait drops -g for a stashed sibling outside the wait scope", () => {
		const plan = planWait({
			targets: [10, 11],
			explicitIds: false,
			scopeIsSession: true,
			isolatedGroup: "pi-bg-tasks-s-abc",
			states: new Map<number, string>([[10, "done"], [11, "running"]]),
			groupOf: () => "pi-bg-tasks-s-abc",
			stashedGroups: new Set(["pi-bg-tasks-s-abc"]),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).toEqual(["wait", "-q", "10", "11"]);
		expect(plan.stashed).toEqual([]);
	});

	test("planWait keeps -g for a whole-group wait with nothing dropped", () => {
		const plan = planWait({
			targets: [10, 11],
			explicitIds: false,
			scopeIsSession: true,
			isolatedGroup: "pi-bg-tasks",
			states: new Map<number, string>([[10, "done"], [11, "done"]]),
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set(),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).toEqual(["wait", "-q", "-g", "pi-bg-tasks", "10", "11"]);
	});

	// `-g` stands for every task in the group, so it may stand in for the ids
	// only for a group this session owns alone. The legacy migration group is
	// named after the last eight characters of the session id, so two sessions
	// can share it, and the default group belongs to no session at all: `-g`
	// there waits for tasks this session never asked about.
	test("planWait names the ids when the group is not this session's own", () => {
		for (const group of ["pi-bg-tasks-1234abcd", "pi-bg-tasks"]) {
			const plan = planWait({
				targets: [10, 11],
				explicitIds: false,
				scopeIsSession: true,
				isolatedGroup: "pi-bg-tasks-s-abc",
				states: new Map<number, string>([[10, "done"], [11, "running"]]),
				groupOf: () => group,
				stashedGroups: new Set(),
				pausedGroups: new Set(),
			});
			expect(plan.kind).toBe("wait");
			if (plan.kind !== "wait") return;
			expect(plan.args).not.toContain("-g");
			expect(plan.args).toEqual(["wait", "-q", "10", "11"]);
		}
	});

	// A directory scope is a filter the caller named. `-g` stands for every
	// task in the group, so it would replace that filter with the tasks of
	// other directories; naming the ids is the only way to keep the filter.
	test("planWait names the ids for a directory-scoped wait instead of the group", () => {
		const plan = planWait({
			targets: [10, 11],
			explicitIds: false,
			scopeIsSession: false,
			isolatedGroup: "pi-bg-tasks",
			states: new Map<number, string>([[10, "done"], [11, "running"]]),
			groupOf: () => "pi-bg-tasks",
			stashedGroups: new Set(),
			pausedGroups: new Set(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.args).not.toContain("-g");
		expect(plan.args).toEqual(["wait", "-q", "10", "11"]);
	});

	test("planWait keeps a target absent from the state map waitable", () => {
		const plan = planWait({
			targets: [10, 12],
			explicitIds: true,
			scopeIsSession: true,
			isolatedGroup: undefined,
			states: new Map<number, string>([[10, "stashed"]]),
			groupOf: () => "g",
			stashedGroups: new Set(["g"]),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("wait");
		if (plan.kind !== "wait") return;
		expect(plan.ids).toEqual([12]);
	});

	test("planWait reports a scope where every target is stashed", () => {
		const stashed = new Map<number, string>([[9, "stashed"], [14, "stashed"]]);
		const plan = planWait({
			targets: [9, 14],
			explicitIds: true,
			scopeIsSession: true,
			isolatedGroup: undefined,
			states: stashed,
			groupOf: () => "g",
			stashedGroups: new Set(["g"]),
			pausedGroups: new Set<string>(),
		});
		expect(plan.kind).toBe("nothing-to-wait-for");
		if (plan.kind !== "nothing-to-wait-for") return;
		expect(plan.stashed).toEqual([9, 14]);
	});

	test("planWait treats an empty scope as empty", () => {
		const plan = planWait({ targets: [], explicitIds: false, scopeIsSession: true, isolatedGroup: undefined, states: new Map(), groupOf: () => "g", stashedGroups: new Set(), pausedGroups: new Set() });
		expect(plan.kind).toBe("empty");
	});

	test("index.ts wires the snapshot's paused and stashed groups into the wait", () => {
		// A paused task can never settle, so a wait that covers its group has to
		// name the task ids instead. The rule lives in `planWait`, but the groups
		// it needs are read at the call site, and no test reached that call site:
		// replacing `pausedGroups: pausedGroupsOf(waitState)` with an empty set
		// left the suite green while the wait named the whole group again — the
		// wait that can never settle. A behavioural test cannot see the call
		// site, so assert the call site itself, the way the delivery test pins
		// its own.
		const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "");
		expect(src).toMatch(/^\s*stashedGroups: stashedGroupsOf\(waitState\),$/m);
		expect(src).toMatch(/^\s*pausedGroups: pausedGroupsOf\(waitState\),$/m);
	});
});
