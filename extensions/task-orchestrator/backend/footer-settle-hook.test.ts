import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

// The `agent_before_settle` hook, end to end.
//
// The hook's promise is that the footer is current before the run
// finalizes. That promise has two failure modes this test pins:
//
//   1. The hook resolves before the footer is updated. It used to: the
//      poll's coalescing dropped the request when a pass was already
//      running, so the hook waited for nothing.
//   2. The hook holds up agent completion. The daemon is optional and a
//      stalled `pueue status` can take its full CLI timeout, so the wait
//      is bounded.
//
// A fake `pueue` binary stands in for the daemon. It reports a NEW
// running-task count on every `status` call, so each poll pass renders a
// DIFFERENT footer: the footer text changing is proof that the pass
// under test was the one that rendered it. The daemon also stalls on
// demand, so the test can assert how long the hook took.
//
// The discriminating scenario is "a pass is already running when the
// hook fires": that is the case the old coalescing dropped on the floor.
// A hook that merely awaited the idle path would still pass the other
// tests, so only this one fails against the pre-fix behaviour.

const EXTENSION_DIR = path.resolve(import.meta.dir, "..");
const EXTENSION_PATH = path.join(EXTENSION_DIR, "index.ts");
const SESSION_ID = "session-under-test";
// The session's preferred group: `pi-bg-tasks-s-<sha256(sessionId)[0..16]>`.
const GROUP_NAME = `pi-bg-tasks-s-${createHash("sha256").update(SESSION_ID).digest("hex").slice(0, 16)}`;

// The footer poll interval. `pueue-process.ts` reads it at module load,
// and that module is cached for the whole test file, so it must be set
// before the first import of the extension. A short interval lets a test
// keep a poll pass in flight on demand.
process.env.BG_TASKS_POLL_MS = "150";

type FakePueue = {
	bin: string;
	dir: string;
	/** Milliseconds the fake daemon stalls before answering `status`. */
	stallMs: number;
	/** How many `status` calls the fake daemon has answered. */
	statusCalls: () => number;
};

function makeFakePueue(): FakePueue {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-"));
	const counterFile = path.join(dir, "status-calls");
	// The daemon reports one Running task PER status call it has
	// answered, so the footer count grows with every poll pass.
	const tasksFor = (count: number) => {
		const tasks: Record<string, unknown> = {};
		for (let id = 7; id < 7 + count; id += 1) {
			tasks[String(id)] = {
				id,
				group: GROUP_NAME,
				label: `pi-session:${SESSION_ID};completion:follow-up`,
				status: { Running: { pid: 1000 + id } },
				command: "sleep 600",
				path: os.tmpdir(),
				created_at: new Date().toISOString(),
			};
		}
		return { tasks, groups: {} };
	};
	// The task JSON is pre-rendered for a generous range of counts; the
	// script picks the file matching the current count.
	for (let count = 0; count <= 40; count += 1) {
		fs.writeFileSync(path.join(dir, `tasks-${count}.json`), JSON.stringify(tasksFor(count)));
	}
	fs.writeFileSync(counterFile, "0");
	return {
		bin: fakeBin(),
		dir,
		stallMs: 0,
		statusCalls: () => Number(fs.readFileSync(counterFile, "utf8").trim() || "0"),
	};
}

// The fake `pueue` binary is SHARED across tests. `pueue-process.ts`
// caches the resolved bin path at module scope, and `?case=` busts the
// cache for index.ts only — its transitive imports (pueue-process,
// session-groups) are cached once for the whole file. A per-test bin
// path would be resolved on the first test and then point at a removed
// directory for every later test. The script reads FAKE_PUEUE_DIR and
// FAKE_PUEUE_STALL_MS from the environment at invocation time, so one
// bin serves every test.
let sharedBin: string | null = null;
function fakeBin(): string {
	if (sharedBin) return sharedBin;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-bin-"));
	const bin = path.join(dir, "pueue");
	fs.writeFileSync(
		bin,
		[
			"#!/bin/sh",
			// The real invocation is `pueue --color never status --json --group X`,
			// so the subcommand is the third argument, not the first.
			'if [ "$3" = "status" ]; then',
			// FAKE_PUEUE_STALL_MS is milliseconds; `sleep` takes seconds.
			'  if [ -n "$FAKE_PUEUE_STALL_MS" ] && [ "$FAKE_PUEUE_STALL_MS" != "0" ]; then',
			'    sleep "$(awk "BEGIN {print $FAKE_PUEUE_STALL_MS/1000}")"',
			"  fi",
			'  n=$(cat "$FAKE_PUEUE_DIR/status-calls" 2>/dev/null || echo 0)',
			"  n=$((n + 1))",
			'  echo "$n" > "$FAKE_PUEUE_DIR/status-calls"',
			'  cat "$FAKE_PUEUE_DIR/tasks-$n.json"',
			"  exit 0",
			"fi",
			"echo '{}'",
			"exit 0",
		].join("\n"),
		{ mode: 0o755 },
	);
	sharedBin = bin;
	return bin;
}

type Harness = {
	emit: (event: string) => Promise<void>;
	statuses: Array<{ key: string; value: unknown }>;
	/** The last footer text the extension rendered. */
	lastFooter: () => string | undefined;
	/** Run the `bg_task` tool. `action=list` triggers a footer refresh. */
	bgTask: (params: Record<string, unknown>) => Promise<unknown>;
};

/** Drive the extension through a fake Pi host. */
async function withExtension<T>(fake: FakePueue, body: (ctx: Harness) => Promise<T>): Promise<T> {
	const previousBin = process.env.BG_TASKS_PUEUE_BIN;
	const previousPueued = process.env.BG_TASKS_PUEUED_BIN;
	const previousStall = process.env.FAKE_PUEUE_STALL_MS;
	const previousSettle = process.env.BG_TASKS_SETTLE_FOOTER_MS;
	const previousTmp = process.env.TMPDIR;
	// The extension's delivery stores live under `<tmpdir>/pi-bg-tasks`.
	// A live Pi session uses the same files, and session_start purges
	// foreign settled rows, so the harness MUST NOT touch the
	// developer's real state dir.
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-state-"));
	process.env.TMPDIR = stateDir;
	process.env.BG_TASKS_PUEUE_BIN = fake.bin;
	process.env.BG_TASKS_PUEUED_BIN = fake.bin;
	process.env.FAKE_PUEUE_DIR = fake.dir;
	process.env.FAKE_PUEUE_STALL_MS = String(fake.stallMs);

	const statuses: Array<{ key: string; value: unknown }> = [];
	const listeners: Record<string, Function[]> = {};
	const tools: Record<string, { execute: Function }> = {};
	const mockPi = {
		on(event: string, fn: Function) {
			(listeners[event] = listeners[event] || []).push(fn);
			return () => {};
		},
		registerTool(tool: { name: string; execute: Function }) {
			tools[tool.name] = tool;
		},
		registerCommand() {},
		sendMessage() {},
		appendEntry() {},
	};
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			setStatus(key: string, value: unknown) {
				statuses.push({ key, value });
			},
			notify() {},
		},
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getCwd: () => os.tmpdir(),
		},
		isIdle: () => true,
	};
	try {
		// The import is inside the try: a throw here must still restore
		// the environment, or the fake env leaks into later tests and
		// masks the real failure.
		const mod = await import(`${EXTENSION_PATH}?case=${Math.random()}`);
		mod.default(mockPi as never);
		return await body({
			emit: async (event: string) => {
				for (const fn of listeners[event] ?? []) await fn({ reason: "new" }, ctx);
			},
			statuses,
			lastFooter: () => {
				const rendered = statuses.filter((entry) => entry.key === "bg-tasks");
				const last = rendered.at(-1);
				return last === undefined ? undefined : String(last.value);
			},
			bgTask: async (params: Record<string, unknown>) => {
				const tool = tools["bg_task"];
				if (!tool) throw new Error("bg_task tool was not registered");
				return tool.execute("call-1", params, undefined, undefined, ctx);
			},
		});
	} finally {
		// Stop the footer timer and any in-flight pass before tearing
		// down the fake daemon; otherwise each test leaks a setInterval
		// that keeps spawning against a removed binary and pollutes the
		// next test's timing.
		try {
			for (const fn of listeners["session_shutdown"] ?? []) await fn({ reason: "quit" }, ctx);
		} catch {
			// Shutdown is best-effort in the harness.
		}
		if (previousBin === undefined) delete process.env.BG_TASKS_PUEUE_BIN;
		else process.env.BG_TASKS_PUEUE_BIN = previousBin;
		if (previousPueued === undefined) delete process.env.BG_TASKS_PUEUED_BIN;
		else process.env.BG_TASKS_PUEUED_BIN = previousPueued;
		if (previousStall === undefined) delete process.env.FAKE_PUEUE_STALL_MS;
		else process.env.FAKE_PUEUE_STALL_MS = previousStall;
		if (previousSettle === undefined) delete process.env.BG_TASKS_SETTLE_FOOTER_MS;
		else process.env.BG_TASKS_SETTLE_FOOTER_MS = previousSettle;
		if (previousTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmp;
		delete process.env.FAKE_PUEUE_DIR;
		fs.rmSync(fake.dir, { recursive: true, force: true });
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
}

/** Wait until the extension has rendered a footer, or the budget runs out. */
async function waitForFooter(h: Harness, budgetMs = 5_000): Promise<string | undefined> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		const footer = h.lastFooter();
		if (footer !== undefined) return footer;
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
	}
	return undefined;
}

describe("agent_before_settle footer refresh", () => {
	test("the hook waits for a poll pass and renders the footer", async () => {
		const fake = makeFakePueue();
		await withExtension(fake, async (h) => {
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();

			// The fake daemon reports one more running task per status
			// call, so the footer text changes on every pass. A footer
			// that CHANGED was rendered by the hook's own pass — not by
			// the session-start poll that had already finished.
			await h.emit("agent_before_settle");
			const after = h.lastFooter();
			expect(after).toBeDefined();
			expect(after).not.toBe(before);
			expect(after).toContain("running");
		});
	}, 15_000);

	test("the hook renders a fresh footer even when a poll pass is already running", async () => {
		// The discriminating case. The old coalescing dropped a refresh
		// requested while a pass was running: the hook resolved at once
		// and the footer kept the pre-hook rendering.
		//
		// The fake daemon reports one more running task per `status`
		// call, so the footer text changes on EVERY pass. The hook must
		// therefore render a footer that is DIFFERENT from the one it
		// found — which it can only do by waiting for a pass that
		// started after it asked.
		const fake = makeFakePueue();
		// A long stall keeps a poll pass permanently in flight: the
		// footer timer keeps asking for passes, each one takes 3s, so
		// there is always a pass running when the hook fires.
		fake.stallMs = 3_000;
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "15000";
		await withExtension(fake, async (h) => {
			await h.emit("session_start");
			const before = await waitForFooter(h, 20_000);
			expect(before).toBeDefined();

			// Let the timer start another pass, so one is running when
			// the hook fires.
			await new Promise<void>((resolve) => setTimeout(resolve, 500));

			// The footer as it stands RIGHT NOW — before the hook runs.
			// The in-flight pass has not completed yet, so this is the
			// pre-hook rendering.
			const atHookTime = h.lastFooter();
			expect(atHookTime).toBeDefined();

			await h.emit("agent_before_settle");

			// The footer after the hook returned. The hook waited for a
			// pass that started after it asked, so the count grew.
			const after = h.lastFooter();
			expect(after).toBeDefined();
			expect(after).not.toBe(atHookTime);
		});
	}, 40_000);

	test("the hook gives up at its deadline instead of waiting for a stalled daemon", async () => {
		// The daemon is optional. A stalled `pueue status` must not hold
		// up agent completion — the hook returns and the footer keeps its
		// last rendering.
		const fake = makeFakePueue();
		fake.stallMs = 5_000;
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "150";
		await withExtension(fake, async (h) => {
			await h.emit("session_start");
			const started = Date.now();
			await h.emit("agent_before_settle");
			const elapsed = Date.now() - started;
			// Well under the fake daemon's 5s stall: the deadline fired.
			expect(elapsed).toBeLessThan(3_000);
		});
	}, 15_000);

	test("a slow but answering daemon still gets its footer before the hook returns", async () => {
		// The deadline is a bound, not a shortcut: a daemon that answers
		// inside the deadline gets a rendered footer.
		const fake = makeFakePueue();
		fake.stallMs = 120;
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "8000";
		await withExtension(fake, async (h) => {
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();
			await h.emit("agent_before_settle");
			const after = h.lastFooter();
			expect(after).toBeDefined();
			expect(after).not.toBe(before);
		});
	}, 15_000);
});
