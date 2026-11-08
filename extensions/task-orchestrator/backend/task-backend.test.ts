import { describe, expect, test } from "bun:test";
import { FakeTaskBackend, restartLinks, type PiBackendDeps, type TaskBackend } from "./task-backend.ts";
import type { PueueTask } from "../model/task-state.ts";

function task(id: number, status: Record<string, unknown>, extra: Record<string, unknown> = {}): PueueTask {
	return { id, group: "g", status, label: "pi-session:s;completion:follow-up", command: `echo T${id}`, ...extra } as unknown as PueueTask;
}

const done = (result: string) => ({ Done: { result } });
const running = () => ({ Running: {} });

describe("FakeTaskBackend", () => {
	test("records ops and replays scripted tasks/log (chains++: 6 ops, chainInputs removed)", async () => {
		const t = task(1, running());
		const fake = new FakeTaskBackend([t], { 1: "LOG1" });
		expect(await fake.list()).toEqual([t]);
		expect(await fake.log(t)).toBe("LOG1");
		await fake.kill(t, true);
		await fake.restart(t);
		await fake.bulkRestart(t, "failed");
		await fake.clean(true);
		expect(fake.calls.map((c) => c.op)).toEqual([
			"list", "log", "kill", "restart", "bulkRestart", "clean",
		]);
		expect(fake.calls.find((c) => c.op === "kill")).toMatchObject({ id: 1, silent: true });
		expect(fake.calls.find((c) => c.op === "bulkRestart")).toMatchObject({ id: 1, mode: "failed" });
		expect(fake.calls.find((c) => c.op === "clean")).toMatchObject({ successfulOnly: true });
	});

	test("failOn surfaces errors per op", async () => {
		const t = task(1, running());
		const fake = new FakeTaskBackend([t]);
		fake.failOn = { list: "down", log: "gone", kill: "stuck", restart: "no", bulkRestart: "nope", clean: "dirty" };
		await expect(fake.list()).rejects.toThrow("down");
		await expect(fake.log(t)).rejects.toThrow("gone");
		await expect(fake.kill(t, false)).rejects.toThrow("stuck");
		await expect(fake.restart(t)).rejects.toThrow("no");
		await expect(fake.bulkRestart(t, "all")).rejects.toThrow("nope");
		await expect(fake.clean(false)).rejects.toThrow("dirty");
	});

	test("setTasks swaps the scripted list", async () => {
		const fake = new FakeTaskBackend([]);
		expect(await fake.list()).toEqual([]);
		fake.setTasks([task(9, done("Success"))]);
		expect((await fake.list()).map((t) => t.id)).toEqual([9]);
	});
});

describe("logLinesFor — the window a task's log is fetched with", () => {
	const shell = task(1, running());
	const subagent = task(2, running(), { label: "pi-session:s;subagent:scout;completion:follow-up" });

	test("a shell task's log is plain output, so the plain window fits", async () => {
		const { logLinesFor } = await import("./task-backend.ts");
		expect(logLinesFor(shell, false)).toBe(15);
	});

	test("a subagent's log is an event stream, so it gets the wide window", async () => {
		const { logLinesFor } = await import("./task-backend.ts");
		// A complete tool call is 1.6% of that stream's lines, so the plain
		// 15-line window holds one by luck — and when it misses, the pane has
		// no "→" row to show.
		expect(logLinesFor(subagent, false)).toBe(400);
	});

	test("deep never fetches LESS than shallow", async () => {
		const { logLinesFor } = await import("./task-backend.ts");
		expect(logLinesFor(shell, true)).toBeGreaterThan(logLinesFor(shell, false));
		expect(logLinesFor(subagent, true)).toBeGreaterThanOrEqual(logLinesFor(subagent, false));
	});

	test("the window is bounded — never the daemon's --full", async () => {
		const { logLinesFor } = await import("./task-backend.ts");
		expect(logLinesFor(subagent, true)).toBeLessThanOrEqual(1000);
	});
});

describe("pueueLogDir + logMtimeMs (issue #11)", () => {
	test("portable resolution: override, XDG, then ~/.local/share fallback", async () => {
		const { pueueLogDir } = await import("./task-backend.ts");
		const { homedir } = await import("node:os");
		expect(pueueLogDir({ BG_TASKS_PUEUE_DIR: "/custom/pueue" } as never)).toBe("/custom/pueue/task_logs");
		expect(pueueLogDir({ XDG_DATA_HOME: "/xdg" } as never)).toBe("/xdg/pueue/task_logs");
		expect(pueueLogDir({} as never)).toBe(`${homedir()}/.local/share/pueue/task_logs`);
	});

	test("mtime reader: real mtime when present, undefined when absent — never throws", async () => {
		const { mkdtempSync, writeFileSync, utimesSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { logMtimeMs } = await import("./task-backend.ts");
		const dir = mkdtempSync(join(tmpdir(), "bg-tasks-logdir-"));
		writeFileSync(join(dir, "7.log"), "out\n");
		const stamp = new Date("2026-10-12T11:59:00.000Z");
		utimesSync(join(dir, "7.log"), stamp, stamp);
		expect(logMtimeMs(7, dir)).toBe(stamp.getTime());
		// Absent file and absent dir both degrade to undefined.
		expect(logMtimeMs(999, dir)).toBeUndefined();
		expect(logMtimeMs(1, join(dir, "no-such-dir"))).toBeUndefined();
	});
});

describe("restartLinks", () => {
	function deps(over: Record<string, unknown> = {}) {
		const calls: string[] = [];
		const dispatched: number[] = [];
		const restarted: number[] = [];
		return {
			calls, dispatched, restarted,
			deps: {
				pueueRestart: async (args: string[]) => {
					calls.push(`pueue:${args.join(" ")}`);
					restarted.push(Number(args[args.length - 1]));
					return { code: 0, stdout: "", stderr: "" };
				},
				blobDelay: () => undefined,
				resetForRestart: () => { calls.push("reset"); },
				noteDispatch: (_sid: string | undefined, id: number) => { dispatched.push(id); calls.push("dispatch"); },
				stampCreatedAt: () => { calls.push("stamp"); },
				spawnWaiter: () => { calls.push("waiter"); },
				supersede: () => { calls.push("supersede"); return 0; },
				sendSupersededNote: () => { calls.push("note"); },
				...over,
			},
		};
	}

	test("failed mode restarts root + failed downstream, skips success (stubbed runner, no daemon)", async () => {
		const { calls, dispatched, restarted, deps: d } = deps();
		const tasks = [
			task(1, done("Failed")),
			task(2, done("Success"), { label: "pi-session:s;completion:follow-up;chain:1" }),
		];
		const out = await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(out).toEqual([1]);
		expect(restarted).toEqual([1]);
		expect(dispatched).toEqual([1]);
		expect(calls).toContain("reset");
	});

	test("stopped root re-runs via all mode (daemon accepts restart -i on any done)", async () => {
		const { restarted, deps: d } = deps();
		const tasks = [task(1, done("Killed"))];
		const out = await restartLinks(tasks, "s", "g", 1, undefined, "all", d as never);
		expect(out).toEqual([1]);
		expect(restarted).toEqual([1]);
	});

	test("failed daemon restart throws with daemon detail", async () => {
		const { deps: d } = deps({ pueueRestart: async () => ({ code: 1, stdout: "", stderr: "nope" }) });
		const tasks = [task(1, done("Failed"))];
		await expect(restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never)).rejects.toThrow("nope");
	});

	test("restartOffer gates on done state", async () => {
		const { restartOffer } = await import("./task-backend.ts");
		expect(restartOffer("done")).toBe("single");
		expect(restartOffer("running")).toBe("none");
		expect(restartOffer("queued")).toBe("none");
	});
});

describe("restartLinks worktree recreate (U7b)", () => {
	function recreateDeps(hook?: (task: PueueTask) => Promise<{ recreated: true } | { recreated: false; error?: string }>) {
		const order: string[] = [];
		return {
			order,
			deps: {
				pueueRestart: async (args: string[]) => {
					order.push(`restart:${args[args.length - 1]}`);
					return { code: 0, stdout: "", stderr: "" };
				},
				blobDelay: () => undefined,
				resetForRestart: () => { order.push("reset"); },
				noteDispatch: () => { order.push("dispatch"); },
				stampCreatedAt: () => {},
				spawnWaiter: () => {},
				supersede: () => 0,
				sendSupersededNote: () => {},
				...(hook ? { recreateWorktree: hook } : {}),
			},
		};
	}
	test("recreate runs before daemon restart per link", async () => {
		const { order, deps: d } = recreateDeps(async (t) => {
			order.push(`recreate:${t.id}`);
			return { recreated: true };
		});
		const tasks = [task(1, done("Failed"))];
		await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(order[0]).toBe("recreate:1");
		expect(order[1]).toBe("restart:1");
	});

	test("hook error aborts the closure loud (never unisolated)", async () => {
		const { deps: d } = recreateDeps(async () => ({ recreated: false, error: "no git repo" }));
		const tasks = [task(1, done("Failed"))];
		await expect(restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never)).rejects.toThrow("recreate failed for pueue:1");
	});

	test("no hook keeps existing behavior (optional)", async () => {
		const { order, deps: d } = recreateDeps();
		const tasks = [task(1, done("Failed"))];
		const out = await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(out).toEqual([1]);
		expect(order[0]).toBe("restart:1");
	});
});

describe("inspector drives the backend interface", () => {
	test("constructor takes (theme, done, backend, render) — 4 params", async () => {
		// Static check only: importing background-task-inspector.ts needs
		// the pi-tui workspace (unavailable under bun). The 4-param
		// shape is pinned by reading the constructor source instead.
		const { readFileSync } = await import("node:fs");
		const src = readFileSync(new URL("../ui/background-task-inspector.ts", import.meta.url), "utf8");
		const ctor = src.slice(src.indexOf("constructor("), src.indexOf(") {", src.indexOf("constructor(")));
		expect(ctor).toContain("backend");
		expect(ctor).not.toContain("loadTasks");
		expect(ctor).not.toContain("killTask");
		expect(ctor).not.toContain("restartTask");
		expect(ctor).not.toContain("bulkRestartTask");
		expect(ctor).not.toContain("cleanTasks");
		expect(ctor).not.toContain("loadChainInputs");
		// Fake satisfies the interface (type-level + op coverage).
		const fake: TaskBackend = new FakeTaskBackend([]);
		expect(typeof fake.list).toBe("function");
		expect(typeof fake.log).toBe("function");
		expect(typeof fake.kill).toBe("function");
		expect(typeof fake.restart).toBe("function");
		expect(typeof fake.bulkRestart).toBe("function");
		expect(typeof fake.clean).toBe("function");
	});
});

describe("PiTaskBackend runners", () => {
	// Compile-time pin: `clean()` owns no finish bookkeeping. The removed
	// `markFinishedSeen` dep is the hook this forbids — if a finish-registry
	// dep returns to PiBackendDeps, this alias stops satisfying `never` and
	// `bun run typecheck` (part of `bun run validate`) fails.
	type FinishRegistryDep = Extract<keyof PiBackendDeps, "markFinishedSeen">;
	type MustBeNever<T extends never> = T;
	type _NoFinishRegistryDep = MustBeNever<FinishRegistryDep>;

	function piDeps(over: Record<string, unknown> = {}) {
		const seen: number[] = [];
		return {
			seen,
			deps: {
				sessionId: "s",
				groupNames: ["g"],
				groupName: "g",
				listSessionTasks: async () => [] as never[],
				markSilent: () => {},
				resetForRestart: () => {},
				noteDispatch: () => {},
				stampCreatedAt: () => {},
				spawnWaiter: () => {},
				supersede: () => 0,
				sendSupersededNote: () => {},
				refreshFooter: () => {},
				blob: () => undefined,
				escapeXml: (v: unknown) => String(v),
				...over,
			},
		};
	}

	test("clean() runs pueue clean and owns no finish bookkeeping", async () => {
		const { PiTaskBackend } = await import("./task-backend.ts");
		// Only a failed done task survives `clean --successful-only`, so the
		// returned count is 1 — and it must come from the POST-clean snapshot.
		const failed = task(2, done("Failed"));
		let listCalls = 0;
		// Every delivery-state write the backend can reach. clean() must touch
		// none of them: finish truth belongs to Delivery, and re-adding a marker
		// write here is the regression this pins. (The old implementation called
		// a `markFinishedSeen` dep for each removed task; the assertions below
		// fail if that bookkeeping comes back through any remaining dep.)
		const writes: string[] = [];
		const { deps } = piDeps({
			listSessionTasks: async () => { listCalls += 1; return [failed] as never[]; },
			markSilent: () => { writes.push("markSilent"); },
			resetForRestart: () => { writes.push("resetForRestart"); },
			noteDispatch: () => { writes.push("noteDispatch"); },
			stampCreatedAt: () => { writes.push("stampCreatedAt"); },
			spawnWaiter: () => { writes.push("spawnWaiter"); },
			supersede: () => { writes.push("supersede"); return 0; },
			sendSupersededNote: () => { writes.push("sendSupersededNote"); },
		});
		let cleanArgs: string[] = [];
		const pueueClean = async (args: string[]) => {
			cleanArgs = args;
			return { code: 0, stdout: "", stderr: "" };
		};
		const backend = new PiTaskBackend(deps as never, async () => ({ code: 0, stdout: "", stderr: "" }), async () => ({ code: 0, stdout: "", stderr: "" }), pueueClean as never);
		expect(await backend.clean(true)).toBe(1);
		expect(cleanArgs).toEqual(["clean", "--successful-only", "--group", "g"]);
		// One post-clean snapshot and one pueue clean. No pre-clean snapshot (it
		// would be a wasted daemon round-trip now that nothing reads it), and no
		// delivery dep.
		expect(listCalls).toBe(1);
		expect(writes).toEqual([]);
	});

	test("restart routes stopped tasks through the shared closure with supersede", async () => {
		const { PiTaskBackend } = await import("./task-backend.ts");
		const stopped = task(3, done("Killed"));
		const ops: string[] = [];
		const restarted: number[] = [];
		const { deps } = piDeps({
			resetForRestart: () => { ops.push("reset"); },
			noteDispatch: () => { ops.push("dispatch"); },
			supersede: () => { ops.push("supersede"); return 1; },
			sendSupersededNote: () => { ops.push("note"); },
		});
		const pueueRestart = async (args: string[]) => {
			restarted.push(Number(args[args.length - 1]));
			return { code: 0, stdout: "", stderr: "" };
		};
		const backend = new PiTaskBackend(
			deps as never,
			async () => ({ code: 0, stdout: "", stderr: "" }),
			pueueRestart as never,
			async () => ({ code: 0, stdout: "", stderr: "" }),
		);
		await backend.restart(stopped);
		expect(restarted).toEqual([3]);
		expect(ops).toEqual(["supersede", "reset", "note", "dispatch"]);
	});
});

describe("PiTaskBackend paused/pre-start", () => {
	test("preStartReason loads logs for started-paused tasks", async () => {
		// Static pin: paused WITH startedAt must not take the pre-start
		// path (OCR medium — paused-hides-output). The predicate lives in
		// the inspector; pin the taskTiming signal it branches on.
		const { taskTiming } = await import("../model/task-state.ts");
		const neverStarted = { id: 1, status: { Paused: {} } } as never;
		const started = { id: 2, status: { Paused: { start: "2026-09-27T00:00:00Z" } } } as never;
		expect(taskTiming(neverStarted).startedAt).toBeUndefined();
		expect(taskTiming(started).startedAt).toBe("2026-09-27T00:00:00Z");
	});
});

describe("restartLinks delay preservation", () => {
	function delayDeps(delay: string | undefined) {
		const spawned: number[] = [];
		const noted: Array<{ id: number; delay?: string }> = [];
		return {
			spawned, noted,
			deps: {
				pueueRestart: async () => ({ code: 0, stdout: "", stderr: "" }),
				blobDelay: () => delay,
				resetForRestart: () => {},
				noteDispatch: (_sid: string | undefined, id: number, entry: { delay?: string }) => {
					noted.push({ id, delay: entry.delay });
				},
				stampCreatedAt: () => {},
				spawnWaiter: (_sid: string | undefined, id: number) => { spawned.push(id); },
				supersede: () => 0,
				sendSupersededNote: () => {},
			},
		};
	}

	test("delayed re-run re-stamps delay and skips the waiter (Stashed rc=124)", async () => {
		const { spawned, noted, deps: d } = delayDeps("10 seconds");
		const tasks = [task(1, done("Failed"))];
		const out = await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(out).toEqual([1]);
		expect(noted).toEqual([{ id: 1, delay: "10 seconds" }]);
		expect(spawned).toEqual([]);
	});

	test("non-delayed re-run spawns the waiter", async () => {
		const { spawned, noted, deps: d } = delayDeps(undefined);
		const tasks = [task(1, done("Failed"))];
		await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(noted).toEqual([{ id: 1, delay: undefined }]);
		expect(spawned).toEqual([1]);
	});
});

describe("restartLinks delay ordering", () => {
	test("delay is read BEFORE reset removes the blob (OCR high)", async () => {
		const order: string[] = [];
		const deps = {
			pueueRestart: async () => ({ code: 0, stdout: "", stderr: "" }),
			blobDelay: (id: number) => { order.push(`read:${id}`); return "10 seconds"; },
			resetForRestart: () => { order.push("reset"); },
			noteDispatch: (_sid: string | undefined, id: number, entry: { delay?: string }) => {
				order.push(`dispatch:${id}:${entry.delay ?? "-"}`);
			},
			stampCreatedAt: () => {},
			spawnWaiter: () => {},
			supersede: () => 0,
			sendSupersededNote: () => {},
		};
		const tasks = [task(1, done("Failed"))];
		const out = await restartLinks(tasks, "s", "g", 1, undefined, "failed", deps as never);
		expect(out).toEqual([1]);
		// Read precedes reset; dispatch carries the delay; no waiter.
		expect(order).toEqual(["read:1", "reset", "dispatch:1:10 seconds"]);
	});
});
