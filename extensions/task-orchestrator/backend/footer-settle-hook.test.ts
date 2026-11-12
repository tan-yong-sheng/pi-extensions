import { describe, expect, test, afterAll } from "bun:test";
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
//      is bounded — but the pass itself is NOT cancelled.
//
// A fake `pueue` daemon stands in for the real one. It is a small Bun
// script that reads a JSON state file the test controls, so a test can
// switch the daemon between "N running tasks" and "all tasks done"
// mid-scenario, and stall each `status` call on demand. Every completed
// `status` call renders a DIFFERENT footer (the running count grows with
// the call number), so a footer that changed is proof that the pass
// under test was the one that rendered it.
//
// The poll interval is NOT overridden: `pueue-process.ts` computes
// `POLL_MS` at module load and caches it for the whole test process, so
// an env override here would be order-dependent and would leak into
// other suites. The waits below are sized generously around the default
// interval instead.

const EXTENSION_DIR = path.resolve(import.meta.dir, "..");
const EXTENSION_PATH = path.join(EXTENSION_DIR, "index.ts");
const SESSION_ID = "session-under-test";
// The session's preferred group: `pi-bg-tasks-s-<sha256(sessionId)[0..16]>`.
const GROUP_NAME = `pi-bg-tasks-s-${createHash("sha256").update(SESSION_ID).digest("hex").slice(0, 16)}`;

type FakeState = {
	/** "running" reports `base + answered` Running tasks; "terminal"
	 * reports `base` Done tasks (none active, so the footer drops). */
	mode: "running" | "terminal";
	base: number;
	/** Milliseconds the fake daemon stalls before answering `status`. */
	stallMs: number;
};

const DEFAULT_STATE: FakeState = { mode: "running", base: 1, stallMs: 0 };

/** The fake `pueue` daemon. One script serves every test: it reads
 * `FAKE_PUEUE_DIR/state.json` on each invocation, so the test can change
 * the daemon's behaviour between calls. */
const FAKE_DAEMON = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_PUEUE_DIR;
const args = process.argv.slice(2);
if (!dir || args.indexOf("status") === -1) {
  process.stdout.write("{}");
  process.exit(0);
}

const readNum = (name) => {
  try { return Number(readFileSync(join(dir, name), "utf8").trim()) || 0; } catch { return 0; }
};
const writeNum = (name, value) => writeFileSync(join(dir, name), String(value));

writeNum("inflight", readNum("inflight") + 1);

const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
const stall = Number(state.stallMs ?? 0);
if (stall > 0) await Bun.sleep(stall);

writeNum("inflight", Math.max(0, readNum("inflight") - 1));
const answered = readNum("answered") + 1;
writeNum("answered", answered);

const tasks = {};
const count = state.mode === "terminal" ? state.base : state.base + answered - 1;
for (let k = 0; k < count; k += 1) {
  const id = 7 + k;
  const status = state.mode === "terminal"
    ? { Done: { result: "Success" } }
    : { Running: { pid: 1000 + id } };
  tasks[String(id)] = {
    id,
    group: state.group,
    label: "pi-session:" + state.sessionId + ";completion:follow-up",
    status,
    command: "sleep 600",
    path: state.path,
    created_at: state.createdAt,
  };
}
process.stdout.write(JSON.stringify({ tasks, groups: {} }));
`;

type Harness = {
	emit: (event: string) => Promise<void>;
	/** The last footer text, or undefined when the footer is empty. */
	footerText: () => string | undefined;
	/** Completed `status` calls — one per finished poll pass. */
	statusCalls: () => number;
	/** `status` calls currently stalled inside the daemon. */
	inFlight: () => number;
	/** Change the daemon's behaviour for subsequent calls. */
	writeState: (patch: Partial<FakeState>) => void;
};

// `pueue-process.ts` caches the resolved bin path at module scope, and
// `?case=` busts the cache for index.ts only — its transitive imports
// (pueue-process, session-groups) are cached once for the whole file.
// A per-test bin path would be resolved on the first test and then
// point at a removed directory for every later test. So the bin is
// SHARED: the daemon reads FAKE_PUEUE_DIR from the environment on each
// invocation, and that variable is set per test.
let sharedBinDir: string | null = null;
function sharedBin(): string {
	if (sharedBinDir) return path.join(sharedBinDir, "pueue");
	sharedBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-bin-"));
	const bin = path.join(sharedBinDir, "pueue");
	fs.writeFileSync(bin, FAKE_DAEMON, { mode: 0o755 });
	return bin;
}

afterAll(() => {
	if (sharedBinDir) fs.rmSync(sharedBinDir, { recursive: true, force: true });
});

/** Drive the extension through a fake Pi host. */
async function withExtension<T>(body: (ctx: Harness) => Promise<T>): Promise<T> {
	const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-"));
	const bin = sharedBin();
	fs.writeFileSync(path.join(fakeDir, "state.json"), JSON.stringify({
		...DEFAULT_STATE,
		group: GROUP_NAME,
		sessionId: SESSION_ID,
		path: os.tmpdir(),
		createdAt: new Date().toISOString(),
	}));
	for (const name of ["answered", "inflight"]) fs.writeFileSync(path.join(fakeDir, name), "0");

	const previousBin = process.env.BG_TASKS_PUEUE_BIN;
	const previousPueued = process.env.BG_TASKS_PUEUED_BIN;
	const previousSettle = process.env.BG_TASKS_SETTLE_FOOTER_MS;
	const previousTmp = process.env.TMPDIR;
	// The extension's delivery stores live under `<tmpdir>/pi-bg-tasks`.
	// A live Pi session uses the same files, and session_start purges
	// foreign settled rows, so the harness MUST NOT touch the
	// developer's real state dir.
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "footer-settle-state-"));
	process.env.TMPDIR = stateDir;
	process.env.BG_TASKS_PUEUE_BIN = bin;
	process.env.BG_TASKS_PUEUED_BIN = bin;
	process.env.FAKE_PUEUE_DIR = fakeDir;

	const statuses: Array<{ key: string; value: unknown }> = [];
	const listeners: Record<string, Function[]> = {};
	const mockPi = {
		on(event: string, fn: Function) {
			(listeners[event] = listeners[event] || []).push(fn);
			return () => {};
		},
		registerTool() {},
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
	const readNum = (name: string) => Number(fs.readFileSync(path.join(fakeDir, name), "utf8").trim() || "0");
	const writeState = (patch: Partial<FakeState>) => {
		const current = JSON.parse(fs.readFileSync(path.join(fakeDir, "state.json"), "utf8"));
		fs.writeFileSync(path.join(fakeDir, "state.json"), JSON.stringify({ ...current, ...patch }));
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
			footerText: () => {
				const value = statuses.filter((entry) => entry.key === "bg-tasks").at(-1)?.value;
				return typeof value === "string" ? value : undefined;
			},
			statusCalls: () => readNum("answered"),
			inFlight: () => readNum("inflight"),
			writeState,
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
		if (previousSettle === undefined) delete process.env.BG_TASKS_SETTLE_FOOTER_MS;
		else process.env.BG_TASKS_SETTLE_FOOTER_MS = previousSettle;
		if (previousTmp === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previousTmp;
		delete process.env.FAKE_PUEUE_DIR;
		fs.rmSync(fakeDir, { recursive: true, force: true });
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
}

/** Wait until the extension has rendered a footer, or the budget runs out. */
async function waitForFooter(h: Harness, budgetMs = 10_000): Promise<string | undefined> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		const footer = h.footerText();
		if (footer !== undefined) return footer;
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
	}
	return undefined;
}

/** Poll `predicate` until it holds or the budget runs out. */
async function waitFor(predicate: () => boolean, budgetMs = 15_000, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise<void>((resolve) => setTimeout(resolve, stepMs));
	}
	return predicate();
}

describe("agent_before_settle footer refresh", () => {
	test("the hook waits for a poll pass and renders the footer", async () => {
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 1, stallMs: 0 });
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();

			// The fake daemon reports one more running task per completed
			// status call, so the footer text changes on every pass. A
			// footer that CHANGED was rendered by the hook's own pass —
			// not by the session-start poll that had already finished.
			await h.emit("agent_before_settle");
			const after = h.footerText();
			expect(after).toBeDefined();
			expect(after).not.toBe(before);
			expect(after).toContain("running");
		});
	}, 20_000);

	test("the hook renders a fresh footer even when a poll pass is already running", async () => {
		// The discriminating case. The old coalescing dropped a refresh
		// requested while a pass was running: the hook resolved at once
		// and the footer kept the pre-hook rendering.
		//
		// The fake daemon stalls every `status` call, so once the footer
		// timer fires there is ALWAYS a pass in flight. The hook must wait
		// for a pass that starts AFTER it asks, which means at least the
		// in-flight pass AND the hook's own pass must complete before it
		// returns.
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "30000";
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 1, stallMs: 0 });
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();

			// Make the daemon stall, then wait for the footer timer to fire
			// and start a pass that will still be running when the hook
			// fires.
			h.writeState({ stallMs: 5_000 });
			const stalled = await waitFor(() => h.inFlight() > 0, 20_000);
			expect(stalled).toBe(true);

			const answeredAtHook = h.statusCalls();
			const atHookTime = h.footerText();
			expect(atHookTime).toBeDefined();

			await h.emit("agent_before_settle");

			// Two passes must have completed since the hook fired: the one
			// that was already stalled, and the one the hook queued. An
			// implementation that merely awaited the in-flight pass (or
			// returned immediately) cannot advance the counter by two.
			expect(h.statusCalls() - answeredAtHook).toBeGreaterThanOrEqual(2);
			const after = h.footerText();
			expect(after).toBeDefined();
			expect(after).not.toBe(atHookTime);
		});
	}, 45_000);

	test("the hook gives up at its deadline instead of waiting for a stalled daemon", async () => {
		// The daemon is optional. A stalled `pueue status` must not hold
		// up agent completion — the hook returns and the footer keeps its
		// last rendering.
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "150";
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 1, stallMs: 0 });
			await h.emit("session_start");
			await waitForFooter(h);

			// Stall the daemon, then fire the hook. The pass it starts
			// takes 5s; the deadline is 150ms.
			h.writeState({ stallMs: 5_000 });
			const started = Date.now();
			await h.emit("agent_before_settle");
			const elapsed = Date.now() - started;
			// The bounded wait actually happened (not an instant return),
			// and it gave up well before the daemon's 5s stall.
			expect(elapsed).toBeGreaterThanOrEqual(100);
			expect(elapsed).toBeLessThan(3_000);
		});
	}, 20_000);

	test("the deadline releases the hook but the late pass still updates the footer", async () => {
		// The other half of the deadline contract: the pass is NOT
		// cancelled. An implementation that aborted the pass on deadline
		// would leave the footer stale forever.
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "150";
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 1, stallMs: 0 });
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();

			h.writeState({ stallMs: 1_000 });
			const answeredAtHook = h.statusCalls();
			await h.emit("agent_before_settle");
			// The hook returned at its deadline, before the pass finished.
			expect(h.statusCalls()).toBe(answeredAtHook);

			// Wait out the stall: the pass completes and renders a footer.
			const updated = await waitFor(() => h.statusCalls() > answeredAtHook, 10_000);
			expect(updated).toBe(true);
			await waitFor(() => h.footerText() !== before, 5_000);
			expect(h.footerText()).not.toBe(before);
		});
	}, 20_000);

	test("a slow but answering daemon still gets its footer before the hook returns", async () => {
		// The deadline is a bound, not a shortcut: a daemon that answers
		// inside the deadline gets a rendered footer.
		process.env.BG_TASKS_SETTLE_FOOTER_MS = "20000";
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 1, stallMs: 0 });
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();

			h.writeState({ stallMs: 200 });
			await h.emit("agent_before_settle");
			const after = h.footerText();
			expect(after).toBeDefined();
			expect(after).not.toBe(before);
		});
	}, 20_000);

	test("the hook clears the footer when the last tracked task finishes", async () => {
		// The business edge this hook exists for: the footer must not
		// still report a running task once every tracked task has reached
		// a terminal state.
		await withExtension(async (h) => {
			h.writeState({ mode: "running", base: 2, stallMs: 0 });
			await h.emit("session_start");
			const before = await waitForFooter(h);
			expect(before).toBeDefined();
			expect(h.footerText()).toContain("running");

			// Every tracked task reaches a terminal state.
			h.writeState({ mode: "terminal", base: 2, stallMs: 0 });
			await h.emit("agent_before_settle");

			// The hook waited for a pass that saw the terminal state, so
			// the footer dropped instead of keeping the stale count.
			expect(h.footerText()).toBeUndefined();
		});
	}, 20_000);
});
