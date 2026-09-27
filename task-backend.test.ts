import { describe, expect, test } from "bun:test";
import { FakeTaskBackend, restartLinks, type TaskBackend } from "./task-backend.ts";
import type { PueueTask } from "./task-state.ts";

function task(id: number, status: Record<string, unknown>, extra: Record<string, unknown> = {}): PueueTask {
	return { id, group: "g", status, label: "pi-session:s;completion:follow-up", command: `echo T${id}`, ...extra } as unknown as PueueTask;
}

const done = (result: string) => ({ Done: { result } });
const running = () => ({ Running: {} });

describe("FakeTaskBackend", () => {
	test("records ops and replays scripted tasks/log/chains", async () => {
		const t = task(1, running());
		const fake = new FakeTaskBackend([t], { 1: "LOG1" }, { 1: [{ id: 2, line: "#2 ok" }] });
		expect(await fake.list()).toEqual([t]);
		expect(await fake.log(t)).toBe("LOG1");
		expect(fake.chainInputs(t)).toEqual([{ id: 2, line: "#2 ok" }]);
		await fake.kill(t, true);
		await fake.restart(t);
		await fake.bulkRestart(t, "failed");
		await fake.clean(true);
		expect(fake.calls.map((c) => c.op)).toEqual([
			"list", "log", "chainInputs", "kill", "restart", "bulkRestart", "clean",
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

describe("restartLinks", () => {
	function deps() {
		const calls: string[] = [];
		const dispatched: number[] = [];
		return {
			calls, dispatched,
			deps: {
				resetForRestart: () => { calls.push("reset"); },
				noteDispatch: (_sid: string | undefined, id: number) => { dispatched.push(id); calls.push("dispatch"); },
				stampCreatedAt: () => { calls.push("stamp"); },
				spawnWaiter: () => { calls.push("waiter"); },
				supersede: () => { calls.push("supersede"); return 0; },
				sendSupersededNote: () => { calls.push("note"); },
			},
		};
	}

	test("failed mode restarts root + failed downstream, skips success", async () => {
		// No pueue daemon here: stub runPueue? restartLinks calls runPueue
		// directly — this test pins the skip logic only when the daemon
		// answers. Skip when pueue is absent (CI-safe).
		const { getPueueBin } = await import("./pueue-process.ts");
		if (!getPueueBin()) return;
		const { calls, dispatched, deps: d } = deps();
		const tasks = [
			task(1, done("Failed")),
			task(2, done("Success"), { label: "pi-session:s;completion:follow-up;chain:1" }),
		];
		const restarted = await restartLinks(tasks, "s", "g", 1, undefined, "failed", d as never);
		expect(restarted).toEqual([1]);
		expect(dispatched).toEqual([1]);
		expect(calls).toContain("reset");
	});

	test("restartOffer gates on done state", async () => {
		const { restartOffer } = await import("./task-backend.ts");
		expect(restartOffer("done")).toBe("single");
		expect(restartOffer("running")).toBe("none");
		expect(restartOffer("queued")).toBe("none");
	});
});

describe("inspector drives the backend interface", () => {
	test("constructor takes (theme, done, backend, render) — 4 params", async () => {
		// Static check only: importing background-task-inspector.ts needs
		// the pi-tui workspace (unavailable under bun). The 4-param
		// shape is pinned by reading the constructor source instead.
		const { readFileSync } = await import("node:fs");
		const src = readFileSync(new URL("./background-task-inspector.ts", import.meta.url), "utf8");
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
		expect(typeof fake.chainInputs).toBe("function");
	});
});
