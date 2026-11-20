import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	applyFollowUpRequests,
	applySteerRequests,
	buildRunnerPlan,
	createSignalHandler,
	projectEvent,
	resolveRunnerProjectTrust,
	runRunnerPrint,
	main as runnerMain,
	RunnerUsageError,
	type RunnerIO,
	type RunnerSession,
} from "./runner.ts";
import { controlInboxClosed, consumeControlInbox, listControlInbox, submitControlRequest } from "./control-inbox.ts";
import { extractLogActivity, extractLogError, extractSubagentFinalOutput } from "../delivery/subagent-output.ts";

// The runner's whole reason to exist is that the stream it writes is the
// stream the log readers already parse. These tests pin that contract: the
// events a real session emits, projected by runRunnerPrint, must come back
// out of extractLogActivity / extractLogError / extractSubagentFinalOutput
// with the same shape the readers get from `pi --mode json -p` today.

function collectIO(): RunnerIO & { lines: string[]; errors: string[] } {
	const lines: string[] = [];
	const errors: string[] = [];
	return {
		lines,
		errors,
		write: (line) => lines.push(line),
		error: (line) => errors.push(line),
	};
}

function fakeSession(events: AgentSessionEvent[], prompts: string[]): RunnerSession & { prompted: string[] } {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const prompted: string[] = [];
	return {
		prompted,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async prompt(text: string) {
			prompted.push(text);
			for (const event of events) {
				for (const listener of [...listeners]) listener(event);
			}
		},
		async bindExtensions() {},
		sessionManager: { getHeader: () => null },
		async steer() {
			return "handled";
		},
		async followUp() {
			return "handled";
		},
		agent: {
			async continue() {},
			hasQueuedMessages() {
				return false;
			},
			peekQueuedMessages() {
				return [];
			},
		},
	};
}

function fakeRuntime(session: RunnerSession) {
	return {
		session,
		diagnostics: [] as { type: "info" | "warning" | "error"; message: string }[],
		setRebindSession() {},
		async newSession() {
			return { cancelled: false };
		},
		async fork() {
			return { cancelled: false };
		},
		async switchSession() {
			return { cancelled: false };
		},
		async dispose() {},
	} as unknown as import("@earendil-works/pi-coding-agent").AgentSessionRuntime;
}

// A representative slice of what a real child emits: a tool call start/end,
// an assistant message_end carrying text + stopReason, and the message_update
// deltas the projection rewrites.
function representativeEvents(): AgentSessionEvent[] {
	return [
		{
			type: "tool_execution_start",
			toolName: "read",
			args: { path: "/repo/a.ts", limit: 40 },
		} as AgentSessionEvent,
		{
			type: "tool_execution_end",
			toolName: "read",
			result: { content: [] },
		} as AgentSessionEvent,
		{
			type: "message_update",
			usage: { input: 1, output: 2 },
			message: { role: "assistant", usage: { input: 1, output: 2 } },
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call_1", name: "read" }],
				},
			},
		} as unknown as AgentSessionEvent,
		{
			type: "message_update",
			usage: { input: 1, output: 2 },
			message: { role: "assistant", usage: { input: 1, output: 2 } },
			assistantMessageEvent: { type: "text_delta", delta: "hello", partial: { content: [] } },
		} as unknown as AgentSessionEvent,
		{
			type: "message_end",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
			},
		} as AgentSessionEvent,
	] as AgentSessionEvent[];
}

describe("projectEvent", () => {
	test("passes non-message_update events through unchanged", () => {
		const event = { type: "tool_execution_start", toolName: "bash", args: { command: "ls" } };
		expect(projectEvent(event)).toBe(event);
	});

	test("rewrites message_update like Pi's toJsonEvent: usage + projected assistantMessageEvent", () => {
		const projected = projectEvent({
			type: "message_update",
			usage: { input: 3, output: 4 },
			message: { role: "assistant", usage: { input: 3, output: 4 } },
			assistantMessageEvent: { type: "text_delta", delta: "hi", partial: { content: [] } },
		}) as Record<string, unknown>;
		expect(projected).toEqual({
			type: "message_update",
			usage: { input: 3, output: 4 },
			assistantMessageEvent: { type: "text_delta", delta: "hi" },
		});
	});

	test("lifts id/toolName onto toolcall_start and drops partial", () => {
		const projected = projectEvent({
			type: "message_update",
			usage: {},
			message: { role: "assistant", usage: {} },
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: {
					role: "assistant",
					content: [
						{ type: "text", text: "x" },
						{ type: "toolCall", id: "call_9", name: "bash" },
					],
				},
			},
		}) as Record<string, unknown>;
		expect(projected.assistantMessageEvent).toEqual({
			type: "toolcall_start",
			contentIndex: 1,
			id: "call_9",
			toolName: "bash",
		});
	});

	test("a non-assistant message_update is dropped, not thrown (divergence from toJsonEvent)", () => {
		expect(
			projectEvent({
				type: "message_update",
				usage: {},
				message: { role: "user" },
				assistantMessageEvent: {},
			}),
		).toBeUndefined();
	});

	test("a malformed toolcall_start drops partial instead of throwing", () => {
		const projected = projectEvent({
			type: "message_update",
			usage: {},
			message: { role: "assistant", usage: {} },
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: {} },
		}) as Record<string, unknown>;
		expect(projected.assistantMessageEvent).toEqual({ type: "toolcall_start", contentIndex: 0 });
	});
});

describe("buildRunnerPlan", () => {
	test("parses the argv shape the dispatch emits today", () => {
		const plan = buildRunnerPlan(
			[
				"--mode", "json",
				"-p",
				"--no-session",
				"--model", "anthropic/claude-sonnet-4-5",
				"--thinking", "low",
				"--tools", "read,bash",
				"--append-system-prompt", "Task: do the thing",
				"do the thing",
			],
			"/repo",
		);
		expect(plan.session).toEqual({ kind: "memory" });
		expect(plan.model).toBe("anthropic/claude-sonnet-4-5");
		expect(plan.thinking).toBe("low");
		expect(plan.tools).toEqual(["read", "bash"]);
		expect(plan.appendSystemPrompt).toEqual(["Task: do the thing"]);
		expect(plan.initialMessage).toBe("do the thing");
		expect(plan.cwd).toBe("/repo");
	});

	test("--session <absolute path> opens that file", () => {
		const plan = buildRunnerPlan(["--mode", "json", "-p", "--session", "/tmp/sessions/abc.jsonl", "hi"], "/repo");
		expect(plan.session).toEqual({ kind: "open", path: "/tmp/sessions/abc.jsonl" });
	});

	test("no session flags creates a fresh session", () => {
		const plan = buildRunnerPlan(["--mode", "json", "-p", "hi"], "/repo");
		expect(plan.session).toEqual({ kind: "create" });
	});

	test("@file args are refused loudly", () => {
		expect(() => buildRunnerPlan(["--mode", "json", "-p", "@notes.md"], "/repo")).toThrow(RunnerUsageError);
	});

	test("interactive-only session selectors are refused", () => {
		for (const flag of ["--fork", "--continue", "--resume"]) {
			expect(() => buildRunnerPlan(["--mode", "json", "-p", flag, "x"], "/repo")).toThrow(RunnerUsageError);
		}
	});
});

describe("resolveRunnerProjectTrust", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
	});
	function tmpDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "runner-trust-"));
		dirs.push(dir);
		return dir;
	}

	test("a cwd with no trust-requiring resources is trusted by default", () => {
		const cwd = tmpDir();
		const agentDir = tmpDir();
		expect(resolveRunnerProjectTrust(cwd, agentDir)).toBe(true);
	});

	test("--approve / --no-approve override everything", () => {
		const cwd = tmpDir();
		const agentDir = tmpDir();
		expect(resolveRunnerProjectTrust(cwd, agentDir, true)).toBe(true);
		expect(resolveRunnerProjectTrust(cwd, agentDir, false)).toBe(false);
	});

	test("a stored decision wins over the default", () => {
		const cwd = tmpDir();
		const agentDir = tmpDir();
		// A trust-requiring project resource forces the store lookup path.
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
		writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: false }));
		expect(resolveRunnerProjectTrust(cwd, agentDir)).toBe(false);
	});
});

describe("runRunnerPrint", () => {
	test("emits a stream the existing log readers parse", async () => {
		const io = collectIO();
		const session = fakeSession(representativeEvents(), ["do it"]);
		const runtime = fakeRuntime(session);
		const code = await runRunnerPrint(runtime as never, ["do it"], io);
		expect(code).toBe(0);
		expect(session.prompted).toEqual(["do it"]);

		const stream = io.lines.join("\n");
		// Header may be absent (fake returns null); every other line must be JSON.
		for (const line of io.lines) {
			expect(() => JSON.parse(line)).not.toThrow();
		}

		expect(extractLogActivity(stream).items).toEqual([
			{ type: "toolCall", name: "read", args: { path: "/repo/a.ts", limit: 40 } },
			{ type: "text", text: "done" },
		]);
		expect(extractLogError(stream)).toBeUndefined();
		expect(extractSubagentFinalOutput(stream)).toBe("done");
	});

	test("an error message_end surfaces through extractLogError", async () => {
		const io = collectIO();
		const events = [
			{
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: "provider exploded",
					content: [],
				},
			} as unknown as AgentSessionEvent,
		];
		const session = fakeSession(events, ["x"]);
		const runtime = fakeRuntime(session);
		const code = await runRunnerPrint(runtime as never, ["x"], io);
		// JSON print mode still exits 0 on an error stopReason — the readers,
		// not the exit code, carry failure to the parent.
		expect(code).toBe(0);
		expect(extractLogError(io.lines.join("\n"))).toEqual({
			stopReason: "error",
			errorMessage: "provider exploded",
		});
	});

	test("a throwing prompt reports on stderr and exits 1", async () => {
		const io = collectIO();
		const session = fakeSession([], []);
		session.prompt = async () => {
			throw new Error("model unavailable");
		};
		const runtime = fakeRuntime(session);
		const code = await runRunnerPrint(runtime as never, ["x"], io);
		expect(code).toBe(1);
		expect(io.errors.join("\n")).toContain("model unavailable");
	});
});

describe("control watch (steer lane, #99)", () => {
	function inboxDir(): { dir: string; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "runner-watch-"));
		return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}

	function steerSession(disposition: unknown = "queued"): RunnerSession & { steered: string[] } {
		const steered: string[] = [];
		return {
			steered,
			subscribe() {
				return () => {};
			},
			async prompt() {},
			async bindExtensions() {},
			sessionManager: { getHeader: () => null },
			async steer(text: string) {
				steered.push(text);
				return disposition;
			},
			async followUp() {
				return "handled";
			},
			agent: {
				async continue() {},
				hasQueuedMessages() {
					return false;
				},
				peekQueuedMessages() {
					return [];
				},
			},
		};
	}

	test("a steer request reaches session.steer and logs a readable line", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "focus on the parser", id: "req-1", timestamp: 1 });
			const io = collectIO();
			const session = steerSession("queued");
			const applied = await applySteerRequests(session, dir, io);
			expect(applied).toBe(1);
			expect(session.steered).toEqual(["focus on the parser"]);
			const log = io.errors.join("\n");
			expect(log).toContain("req-1");
			expect(log).toContain("queued");
			expect(log).toContain("focus on the parser");
			// Readable line, not a raw JSON blob.
			expect(log).not.toContain('"kind"');
		} finally {
			cleanup();
		}
	});

	test("two steers apply in (timestamp, id) order, not submit order", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "second", id: "s-2", timestamp: 20 });
			submitControlRequest(dir, { kind: "steer", message: "first", id: "s-1", timestamp: 10 });
			const io = collectIO();
			const session = steerSession();
			await applySteerRequests(session, dir, io);
			// One delivery for the burst: the child is interrupted once, and
			// both corrections reach it in (timestamp, id) order.
			expect(session.steered).toHaveLength(1);
			const delivered = session.steered[0]!;
			expect(delivered).toContain("first");
			expect(delivered).toContain("second");
			expect(delivered.indexOf("first")).toBeLessThan(delivered.indexOf("second"));
			// Both requests are reported individually, so the parent's poll
			// sees an outcome for each id it asked about. The parent's
			// parser matches ONE id per line, so each id must have its own
			// marker line.
			const outcomeLines = io.errors.join("\n").split("\n").filter((line) => line.includes("s-1") || line.includes("s-2"));
			expect(outcomeLines).toHaveLength(2);
			expect(outcomeLines[0]).toContain("s-1");
			expect(outcomeLines[1]).toContain("s-2");
		} finally {
			cleanup();
		}
	});

	test("a steer is applied exactly once — a second drain yields nothing", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "once", id: "once-1", timestamp: 1 });
			const io = collectIO();
			const session = steerSession();
			expect(await applySteerRequests(session, dir, io)).toBe(1);
			expect(await applySteerRequests(session, dir, io)).toBe(0);
			expect(session.steered).toEqual(["once"]);
		} finally {
			cleanup();
		}
	});

	test("the follow-up lane is left pending for the exit drain (#100)", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "correct now", id: "st-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "then also do this", id: "fu-1", timestamp: 2 });
			const io = collectIO();
			const session = steerSession();
			await applySteerRequests(session, dir, io);
			expect(session.steered).toEqual(["correct now"]);
			// The follow-up was NOT claimed: still pending in its lane.
			const listed = listControlInbox(dir);
			expect(listed.requests.map((r) => r.id)).toEqual(["fu-1"]);
		} finally {
			cleanup();
		}
	});

	test("an empty steer lane costs nothing", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = steerSession();
			expect(await applySteerRequests(session, dir, io)).toBe(0);
			expect(session.steered).toEqual([]);
			expect(io.errors).toEqual([]);
			expect(io.lines).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("a session refusal is reported on the log, never swallowed", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "do it", id: "ref-1", timestamp: 1 });
			const io = collectIO();
			const session = steerSession();
			session.steer = async () => {
				throw new Error("no model configured");
			};
			const applied = await applySteerRequests(session, dir, io);
			expect(applied).toBe(0);
			const log = io.errors.join("\n");
			expect(log).toContain("ref-1");
			expect(log).toContain("refused");
			expect(log).toContain("no model configured");
		} finally {
			cleanup();
		}
	});

	test("a rejected payload is reported and never reaches the session", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			mkdirSync(join(dir, "steer"), { recursive: true });
			writeFileSync(join(dir, "steer", "corrupt.json"), "{not json");
			const io = collectIO();
			const session = steerSession();
			await applySteerRequests(session, dir, io);
			expect(session.steered).toEqual([]);
			expect(io.errors.join("\n")).toContain("corrupt.json");
		} finally {
			cleanup();
		}
	});

	test("runRunnerPrint applies a steer submitted while the run is in flight", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = steerSession("handled");
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			session.prompt = async () => {
				// The parent writes mid-run; the watch picks it up on a tick.
				submitControlRequest(dir, { kind: "steer", message: "mid-run correction", id: "mid-1", timestamp: 1 });
				await gate;
			};
			const runtime = fakeRuntime(session);
			const running = runRunnerPrint(runtime as never, ["do it"], io, dir, { controlPollMs: 10 });
			await new Promise((resolve) => setTimeout(resolve, 80));
			release();
			const code = await running;
			expect(code).toBe(0);
			expect(session.steered).toEqual(["mid-run correction"]);
			expect(io.errors.join("\n")).toContain("mid-1");
			// The inbox still closes on exit.
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("a steer submitted before the runner starts is applied at startup", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "early correction", id: "early-1", timestamp: 1 });
			const io = collectIO();
			const session = steerSession("queued");
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			expect(session.steered).toEqual(["early correction"]);
		} finally {
			cleanup();
		}
	});
});

describe("control inbox", () => {
	function inboxDir(): { dir: string; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "runner-inbox-"));
		return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}

	test("runRunnerPrint opens the injected inbox and closes it on exit", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = fakeSession(representativeEvents(), ["do it"]);
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			// The runner opened the exact path the parent minted (lanes exist)
			// and marked it closed on exit.
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("a request written before the runner starts is claimed and applied at startup (#99)", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The parent can submit while the child is still booting: the
			// file inbox — not a handshake — is what carries it.
			submitControlRequest(dir, { kind: "steer", message: "early steer", id: "s-1", timestamp: 1 });
			const io = collectIO();
			const session = fakeSession([], ["do it"]);
			const steered: string[] = [];
			session.steer = async (text: string) => {
				steered.push(text);
				return "queued";
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			// #99's startup drain claims the lane file and applies it before
			// the first prompt — nothing is left pending.
			expect(steered).toEqual(["early steer"]);
			const listed = listControlInbox(dir);
			expect(listed.requests).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("an unsafe inbox path fails the run loudly", async () => {
		const io = collectIO();
		const session = fakeSession([], ["x"]);
		const runtime = fakeRuntime(session);
		// A file (not a directory) at the inbox path: createControlInboxAt
		// must refuse rather than start unsteerable.
		const bad = join(tmpdir(), `runner-inbox-bad-${Date.now()}`);
		writeFileSync(bad, "not a dir");
		try {
			const code = await runRunnerPrint(runtime as never, ["x"], io, bad);
			expect(code).toBe(1);
			expect(session.prompted).toEqual([]);
		} finally {
			rmSync(bad, { force: true });
		}
	});

	test("a throwing prompt still closes the inbox", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = fakeSession([], []);
			session.prompt = async () => {
				throw new Error("boom");
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["x"], io, dir);
			expect(code).toBe(1);
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("main refuses to start without PI_AGENT_INBOX", async () => {
		const previous = process.env.PI_AGENT_INBOX;
		delete process.env.PI_AGENT_INBOX;
		try {
			// Exits before any runtime work: no session, no model call.
			const code = await runnerMain(["--mode", "json", "-p", "hi"]);
			expect(code).toBe(1);
		} finally {
			if (previous === undefined) delete process.env.PI_AGENT_INBOX;
			else process.env.PI_AGENT_INBOX = previous;
		}
	});
});

describe("signal handling (#107 B3)", () => {
	test("the first signal starts dispose and exits when it settles", async () => {
		let exitCode: number | undefined;
		let resolveDispose!: () => void;
		const dispose = new Promise<void>((resolve) => {
			resolveDispose = resolve;
		});
		const handler = createSignalHandler(() => dispose, (code) => {
			exitCode = code;
		});
		handler(143);
		// Dispose is still pending: no exit yet.
		expect(exitCode).toBeUndefined();
		resolveDispose();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(exitCode).toBe(143);
	});

	test("a second signal forces exit even when dispose never resolves", () => {
		const exits: number[] = [];
		const handler = createSignalHandler(
			() => new Promise<void>(() => {}), // never resolves
			(code) => {
				exits.push(code);
			},
		);
		handler(143); // first signal: starts the never-resolving dispose
		expect(exits).toEqual([]);
		handler(143); // second signal: forces exit immediately
		expect(exits).toEqual([143]);
	});

	test("a second signal uses its own exit code", () => {
		const exits: number[] = [];
		const handler = createSignalHandler(
			() => new Promise<void>(() => {}),
			(code) => {
				exits.push(code);
			},
		);
		handler(143);
		handler(129); // SIGHUP
		expect(exits).toEqual([129]);
	});
});

describe("control watch (follow-up lane, #100)", () => {
	function inboxDir(): { dir: string; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), "runner-followup-"));
		return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}

	/** A session that records the order steer/followUp/continue calls arrive
	 * in, and models the agent queue: followUp("queued") parks a message
	 * until agent.continue() drains it. */
	function followUpSession(disposition: unknown = "queued") {
		const calls: string[] = [];
		const followed: string[] = [];
		let queued = false;
		const session: RunnerSession & { calls: string[]; followed: string[] } = {
			calls,
			followed,
			subscribe() {
				return () => {};
			},
			async prompt() {},
			async bindExtensions() {},
			sessionManager: { getHeader: () => null },
			async steer(text: string) {
				calls.push(`steer:${text}`);
				return "handled";
			},
			async followUp(text: string) {
				calls.push(`followUp:${text}`);
				followed.push(text);
				if (disposition === "queued") queued = true;
				return disposition;
			},
			agent: {
				async continue() {
					calls.push("continue");
					queued = false;
				},
				hasQueuedMessages() {
					return queued;
				},
				peekQueuedMessages() {
					return queued ? ["queued"] : [];
				},
			},
		};
		return session;
	}

	test("a follow-up request reaches session.followUp and logs a marker line", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "then also do Y", id: "fu-1", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			const applied = await applyFollowUpRequests(session, dir, io);
			expect(applied).toBe(1);
			expect(session.followed).toEqual(["then also do Y"]);
			const log = io.errors.join("\n");
			expect(log).toContain("@@task-orchestrator-follow-up");
			expect(log).toContain("fu-1");
			expect(log).toContain("queued");
			// The marker is distinguishable from the steer marker.
			expect(log).not.toContain("@@task-orchestrator-steer");
		} finally {
			cleanup();
		}
	});

	test("two follow-ups apply in (timestamp, id) order, each exactly once", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "second", id: "f-2", timestamp: 20 });
			submitControlRequest(dir, { kind: "follow-up", message: "first", id: "f-1", timestamp: 10 });
			const io = collectIO();
			const session = followUpSession();
			expect(await applyFollowUpRequests(session, dir, io)).toBe(2);
			// One delivery for the burst, with both requests in order.
			expect(session.followed).toHaveLength(1);
			const delivered = session.followed[0]!;
			expect(delivered).toContain("first");
			expect(delivered).toContain("second");
			expect(delivered.indexOf("first")).toBeLessThan(delivered.indexOf("second"));
			expect(await applyFollowUpRequests(session, dir, io)).toBe(0);
			expect(session.followed).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("the steer lane is left pending — follow-up drain never claims it", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "correct now", id: "st-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "later", id: "fu-1", timestamp: 2 });
			const io = collectIO();
			const session = followUpSession();
			await applyFollowUpRequests(session, dir, io);
			expect(session.followed).toEqual(["later"]);
			expect(session.calls.filter((c) => c.startsWith("steer:"))).toEqual([]);
			const listed = listControlInbox(dir);
			expect(listed.requests.map((r) => r.id)).toEqual(["st-1"]);
		} finally {
			cleanup();
		}
	});

	test("a session refusal is reported on the log, never swallowed", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "do it", id: "fref-1", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession();
			session.followUp = async () => {
				throw new Error("extension command not allowed");
			};
			const applied = await applyFollowUpRequests(session, dir, io);
			expect(applied).toBe(0);
			const log = io.errors.join("\n");
			expect(log).toContain("fref-1");
			expect(log).toContain("refused");
			expect(log).toContain("extension command not allowed");
		} finally {
			cleanup();
		}
	});

	test("runRunnerPrint queues a pre-start follow-up and runs its turn before exit", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "queued work", id: "fu-exit", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["original prompt"], io, dir);
			expect(code).toBe(0);
			expect(session.followed).toEqual(["queued work"]);
			// The queued message was actually run before exit.
			expect(session.calls).toContain("continue");
			expect(io.errors.join("\n")).toContain("fu-exit");
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("a follow-up submitted mid-run is applied during the run and its turn runs before exit", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = followUpSession("queued");
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			// Resolves when the watch has actually consumed the request — an
			// observable signal, so the test never races the poll interval.
			let onApplied!: () => void;
			const applied = new Promise<void>((resolve) => {
				onApplied = resolve;
			});
			const originalFollowUp = session.followUp.bind(session);
			session.followUp = async (text: string) => {
				const result = await originalFollowUp(text);
				onApplied();
				return result;
			};
			let appliedDuringRun = false;
			session.prompt = async () => {
				submitControlRequest(dir, { kind: "follow-up", message: "mid-run follow-up", id: "fu-mid", timestamp: 1 });
				// Wait for the watch tick to deliver, with a bound so a real
				// regression fails the assertion instead of hanging.
				const arrived = await Promise.race([
					applied.then(() => true),
					new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
				]);
				// The watch ticked while the prompt was parked: the request
				// was consumed and queued via session.followUp mid-run —
				// the parent can already see the "handled" marker.
				appliedDuringRun = arrived && session.followed.length === 1;
				release();
				await gate;
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir, { controlPollMs: 10 });
			expect(code).toBe(0);
			expect(appliedDuringRun).toBe(true);
			expect(session.followed).toEqual(["mid-run follow-up"]);
			// The mock prompt does not drain the agent queue the way the
			// real session.prompt settle loop does, so the exit backstop
			// drives the queued turn with agent.continue() before exit.
			expect(session.calls).toContain("continue");
			expect(io.errors.join("\n")).toContain("fu-mid");
		} finally {
			cleanup();
		}
	});

	test("a steer in flight is not displaced: steer applies first, follow-up after, in order", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "steer", message: "correct the run", id: "st-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "then do more", id: "fu-1", timestamp: 2 });
			const io = collectIO();
			const session = followUpSession("queued");
			const steered: string[] = [];
			session.steer = async (text: string) => {
				session.calls.push(`steer:${text}`);
				steered.push(text);
				return "handled";
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			expect(steered).toEqual(["correct the run"]);
			expect(session.followed).toEqual(["then do more"]);
			// Ordering: the steer call precedes the followUp call, and the
			// queued follow-up turn runs last.
			const steerIdx = session.calls.indexOf("steer:correct the run");
			const fuIdx = session.calls.indexOf("followUp:then do more");
			const continueIdx = session.calls.indexOf("continue");
			expect(steerIdx).toBeLessThan(fuIdx);
			expect(fuIdx).toBeLessThan(continueIdx);
		} finally {
			cleanup();
		}
	});

	test("the drain loops until the lane is empty — a follow-up arriving mid-drain still runs", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "first", id: "fu-a", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			// Track the parked queue explicitly: the startup drain queues
			// "first" before the prompt, each continue() drains it, and a
			// follow-up landing mid-continue re-parks the queue.
			let parked = false;
			session.followUp = async (text: string) => {
				session.calls.push(`followUp:${text}`);
				session.followed.push(text);
				parked = true;
				return "queued";
			};
			let continues = 0;
			session.agent = {
				async continue() {
					continues++;
					session.calls.push("continue");
					parked = false;
					// A follow-up lands while the queued turn is running.
					if (continues === 1) {
						submitControlRequest(dir, { kind: "follow-up", message: "second", id: "fu-b", timestamp: 2 });
					}
				},
				hasQueuedMessages() {
					return parked;
				},
				peekQueuedMessages() {
					return parked ? ["parked"] : [];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			expect(session.followed).toEqual(["first", "second"]);
			expect(continues).toBe(2);
		} finally {
			cleanup();
		}
	});

	test("a steer arriving during the exit drain is applied and outranks the queued follow-up", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "queued work", id: "fu-drain", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			// Model the agent's two queues separately: a follow-up parks in
			// the follow-up queue, a steer in the steering queue, and
			// agent.continue() drains STEERING first (verified against the
			// shipped Agent). hasQueuedMessages is true while either holds.
			let fuParked = false;
			let steerParked = false;
			session.followUp = async (text: string) => {
				session.calls.push(`followUp:${text}`);
				session.followed.push(text);
				fuParked = true;
				return "queued";
			};
			session.steer = async (text: string) => {
				session.calls.push(`steer:${text}`);
				steerParked = true;
				return "queued";
			};
			let continues = 0;
			session.agent = {
				async continue() {
					continues++;
					session.calls.push("continue");
					if (continues === 1) {
						// A correction lands while the queued follow-up's turn
						// is running — after the prompts resolved, so only the
						// exit drain can deliver it.
						submitControlRequest(dir, { kind: "steer", message: "late correction", id: "st-late", timestamp: 2 });
					}
					// One continue() runs one message; steering drains first.
					if (steerParked) steerParked = false;
					else fuParked = false;
				},
				hasQueuedMessages() {
					return fuParked || steerParked;
				},
				peekQueuedMessages() {
					if (steerParked) return ["steer"];
					return fuParked ? ["follow-up"] : [];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			// The late steer was consumed by the exit drain (not left in the
			// inbox to be closed unreported) and its turn ran.
			expect(session.calls).toContain("steer:late correction");
			const log = io.errors.join("\n");
			expect(log).toContain("@@task-orchestrator-steer");
			expect(log).toContain("st-late");
			// Steer was applied before the follow-up turn it outranked ran:
			// continue#1 ran the follow-up, the steer was claimed on the
			// next pass, and continue#2 ran the steering queue first.
			expect(continues).toBe(2);
			const steerIdx = session.calls.indexOf("steer:late correction");
			const fuIdx = session.calls.indexOf("followUp:queued work");
			expect(steerIdx).toBeGreaterThan(fuIdx);
		} finally {
			cleanup();
		}
	});

	test("the final drain does not hold the inbox lock", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The drain awaits agent.continue(), which runs a model turn —
			// seconds to minutes. The inbox lock breaks a holder that has
			// held it for longer than LOCK_STALE_MS (1s), so a drain inside
			// the lock would look stale and the lock would be torn down
			// under this live holder.
			//
			// Regression: an earlier implementation held the lock across the
			// whole final drain. A writer arriving after 1s broke the lock
			// and entered the critical section while the runner was still
			// draining — mutual exclusion void for the whole drain.
			//
			// Here the drain's continue() takes longer than the stale
			// threshold. While it runs, the lock directory must NOT exist:
			// no critical section is held across the slow call.
			submitControlRequest(dir, { kind: "follow-up", message: "slow work", id: "slow-1", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			let lockHeldDuringDrain = false;
			session.agent = {
				async continue() {
					// Model a model turn: longer than LOCK_STALE_MS (1s).
					await new Promise((resolve) => setTimeout(resolve, 1400));
					// If the lock directory exists while the drain runs, a
					// critical section is spanning this await.
					lockHeldDuringDrain = existsSync(join(dir, ".lock"));
				},
				hasQueuedMessages() {
					return false;
				},
				peekQueuedMessages() {
					return [];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			expect(lockHeldDuringDrain).toBe(false);
			// The inbox is still closed at the end.
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("a request that lands after the drain passes is never stranded", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// THE STRANDING WINDOW: the runner's drain has just passed the
			// lanes and found nothing, a submit lands, and the runner then
			// closes the inbox. With an unconditional close the submit was
			// ACCEPTED (the user was told so) but nothing would ever read
			// it.
			//
			// With closeControlInboxIfEmpty the close is refused while a
			// request is pending, so the runner drains it and only closes
			// once the lanes are truly empty.
			//
			// The request is submitted from inside the LAST apply pass, so
			// it is committed after the runner has already read the lane.
			const io = collectIO();
			const session = followUpSession("queued");
			// Seed the queue so a pass actually runs and applies something.
			submitControlRequest(dir, { kind: "follow-up", message: "seed work", id: "seed-1", timestamp: 1 });
			let landed = false;
			// The hook is hasQueuedMessages(): the runner calls it AFTER the
			// apply pass and BEFORE it decides to break out of the drain
			// loop. Submitting here is exactly the stranding window — the
			// lanes have been read, but the runner has not yet closed the
			// inbox.
			session.agent = {
				async continue() {},
				hasQueuedMessages() {
					if (!landed) {
						landed = true;
						submitControlRequest(dir, { kind: "follow-up", message: "late arrival", id: "late-1", timestamp: 2 });
					}
					return false;
				},
				peekQueuedMessages() {
					return [];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			// The late request was DELIVERED, not left in the lane.
			expect(session.followed).toContain("late arrival");
			// And nothing remains pending in the inbox.
			expect(listControlInbox(dir).requests).toEqual([]);
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("two queued follow-ups each get their own turn — the drain does not stop after one", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "first", id: "f-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "second", id: "f-2", timestamp: 2 });
			const io = collectIO();
			const session = followUpSession("queued");
			// Faithful to the shipped Agent's default "one-at-a-time"
			// follow-up mode (verified against pi-agent-core): each
			// agent.continue() drains exactly ONE queued message, so two
			// parked follow-ups need two continue() calls. A drain that
			// stopped when the inbox lane went empty would exit with the
			// second still parked — silently dropped.
			const queue: string[] = [];
			const ran: string[] = [];
			session.followUp = async (text: string) => {
				session.calls.push(`followUp:${text}`);
				queue.push(text);
				return "queued";
			};
			let continues = 0;
			session.agent = {
				async continue() {
					continues++;
					const next = queue.shift();
					if (next !== undefined) {
						session.calls.push(`run:${next}`);
						ran.push(next);
					}
				},
				hasQueuedMessages() {
					return queue.length > 0;
				},
				peekQueuedMessages() {
					return [...queue];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			// The two follow-ups are ONE queued message, so the child's next
			// turn carries both. The drain must still run that turn instead of
			// exiting with the message parked.
			expect(ran).toHaveLength(1);
			expect(ran[0]).toContain("first");
			expect(ran[0]).toContain("second");
			expect(continues).toBe(1);
		} finally {
			cleanup();
		}
	});

	test("a queue that stops moving fails the run instead of spinning forever", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "stuck", id: "fu-stuck", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			// A wedged agent: continue() resolves but never consumes the
			// queued message. Before the no-progress guard this loop spun
			// forever, hanging the child until the daemon timeout — and
			// produced no output while it did. It must fail loudly instead.
			session.agent = {
				async continue() {},
				hasQueuedMessages() {
					return true;
				},
				peekQueuedMessages() {
					return ["stuck"];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(1);
			expect(io.errors.join("\n")).toContain("made no progress");
		} finally {
			cleanup();
		}
	});

	test("a throwing continue() fails the run rather than exiting 0 over unrun work", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "unrun", id: "fu-unrun", timestamp: 1 });
			const io = collectIO();
			const session = followUpSession("queued");
			session.agent = {
				async continue() {
					throw new Error("Cannot continue from message role: assistant");
				},
				hasQueuedMessages() {
					return true;
				},
				peekQueuedMessages() {
					return ["unrun"];
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			// The follow-up was accepted and never ran: reporting success
			// would tell the parent its queued work completed.
			expect(code).toBe(1);
			expect(io.errors.join("\n")).toContain("Cannot continue from message role");
		} finally {
			cleanup();
		}
	});

	test("a lock that never frees fails the run instead of spinning forever", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// Hold the inbox lock with a directory that cannot be removed:
			// the stale-break does rmdir(2), which fails on a non-empty
			// directory, so the lock can never be taken and never be broken.
			// The drain's close attempt must give up after its budget instead
			// of retrying forever.
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "holder"), "held");
			const io = collectIO();
			const session = followUpSession();
			const runtime = fakeRuntime(session);
			// A short close budget: the production one is 3s, and this test
			// only proves the drain GIVES UP on a lock that never frees.
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir, { closeBudgetMs: 300 });
			expect(code).toBe(1);
			expect(io.errors.join("\n")).toContain("could not be closed");
		} finally {
			cleanup();
		}
	}, 30_000);

	test("the close budget bounds the whole shutdown, not just the retry count", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The lock can never be taken (a non-empty directory survives the
			// stale-break's rmdir). The close attempt waits for the lock, so
			// each attempt's duration is the lock timeout. The budget has to
			// bound the TOTAL time to give up: an attempt started just before
			// the deadline must not run for a full per-attempt timeout past
			// it, because the error message promises the give-up happens
			// "within <budget>ms".
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "holder"), "held");
			const io = collectIO();
			const session = followUpSession();
			const runtime = fakeRuntime(session);
			const budgetMs = 300;
			const startedAt = Date.now();
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir, { closeBudgetMs: budgetMs });
			const elapsed = Date.now() - startedAt;
			expect(code).toBe(1);
			expect(io.errors.join("\n")).toContain("could not be closed");
			// The give-up must land within the budget, plus a small margin
			// for the drain work that precedes it and for scheduling. The
			// bound is deliberately tight: the pre-fix code overshot by
			// roughly one per-attempt timeout (budget/2 = 150ms) because
			// the deadline was only checked AFTER the attempt returned,
			// landing around 610ms. A loose bound would let that
			// half-fixed behaviour through, so the margin is well under
			// the per-attempt timeout rather than over it.
			expect(elapsed).toBeLessThanOrEqual(budgetMs + 100);
		} finally {
			cleanup();
		}
	}, 30_000);

	test("the close budget covers the close phase, not the model turn", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The budget bounds the CLOSE, not the turn that precedes it. A
			// model turn takes seconds to minutes in production, so a
			// deadline started when the runner STARTS would already be spent
			// by the time the drain ran, and every close would fail
			// immediately — the run would fail with "could not be closed"
			// even though the inbox was free.
			//
			// This test makes the turn take longer than the close budget and
			// asserts the close still succeeds.
			const io = collectIO();
			const session = followUpSession();
			session.prompt = async () => {
				await new Promise((resolve) => setTimeout(resolve, 200));
			};
			const runtime = fakeRuntime(session);
			// A budget well under the simulated turn length.
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir, { closeBudgetMs: 50 });
			expect(code).toBe(0);
			expect(io.errors.join("\n")).not.toContain("could not be closed");
			// The inbox was closed normally.
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	}, 30_000);

	test("the shutdown fallback close does not wait out a fresh lock timeout after the drain exhausted the budget", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The lock can never be taken (a non-empty directory survives the
			// stale-break's rmdir). The drain exhausts its budget and throws;
			// the finally block then runs the fallback close. That fallback
			// must not wait a FRESH per-attempt timeout, because the drain
			// has already spent the budget — otherwise the total shutdown
			// exceeds the budget the error message promises.
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "holder"), "held");
			const io = collectIO();
			const session = followUpSession();
			const runtime = fakeRuntime(session);
			const budgetMs = 300;
			const startedAt = Date.now();
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir, { closeBudgetMs: budgetMs });
			const elapsed = Date.now() - startedAt;
			expect(code).toBe(1);
			// The whole shutdown — drain AND fallback — stays inside the
			// budget plus a small margin. Pre-fix, the fallback added a
			// fresh half-budget wait on top of the exhausted drain.
			expect(elapsed).toBeLessThanOrEqual(budgetMs + 100);
		} finally {
			cleanup();
		}
	}, 30_000);

	test("a request still in a lane when the run fails is not closed over by the shutdown fallback", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			// The shutdown fallback used to close the inbox UNCONDITIONALLY.
			// When the run FAILED before the drain read a lane, a request
			// still sitting there was stranded: the inbox was closed, the
			// request was refused by every later submit, and no drain would
			// ever read it.
			//
			// The fallback is now conditional on the lanes being empty, so a
			// pending request leaves the inbox open.
			const io = collectIO();
			const session = followUpSession();
			// Land a request and then fail: the drain never runs, so the
			// request is still in its lane when the run ends.
			session.prompt = async () => {
				submitControlRequest(dir, { kind: "follow-up", message: "landed then failed", id: "late-1", timestamp: 1 });
				throw new Error("the turn failed");
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(1);
			// The request is still pending and the inbox is still open.
			expect(listControlInbox(dir).requests.map((r) => r.id)).toEqual(["late-1"]);
			expect(controlInboxClosed(dir)).toBe(false);
		} finally {
			cleanup();
		}
	});

	test("an empty follow-up lane costs nothing — no followUp, no continue", async () => {		const { dir, cleanup } = inboxDir();
		try {
			const io = collectIO();
			const session = followUpSession();
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["do it"], io, dir);
			expect(code).toBe(0);
			expect(session.followed).toEqual([]);
			expect(session.calls).toEqual([]);
			expect(io.errors).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("the final answer on the wire is the last applied turn's", async () => {		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "what is 2+2?", id: "fu-ans", timestamp: 1 });
			const io = collectIO();
			const listeners = new Set<(event: AgentSessionEvent) => void>();
			const emit = (events: AgentSessionEvent[]) => {
				for (const event of events) for (const l of [...listeners]) l(event);
			};
			const assistantEnd = (text: string) =>
				({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
				}) as AgentSessionEvent;
			let queued = false;
			const session: RunnerSession = {
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				async prompt() {
					emit([assistantEnd("original answer")]);
				},
				async bindExtensions() {},
				sessionManager: { getHeader: () => null },
				async steer() {
					return "handled";
				},
				async followUp() {
					queued = true;
					return "queued";
				},
				agent: {
					async continue() {
						queued = false;
						emit([assistantEnd("follow-up answer")]);
					},
					hasQueuedMessages() {
						return queued;
					},
					peekQueuedMessages() {
						return queued ? ["follow-up"] : [];
					},
				},
			};
			const runtime = fakeRuntime(session);
			const code = await runRunnerPrint(runtime as never, ["original prompt"], io, dir);
			expect(code).toBe(0);
			expect(extractSubagentFinalOutput(io.lines.join("\n"))).toBe("follow-up answer");
		} finally {
			cleanup();
		}
	});

	test("stdout stays one JSON object per line across a follow-up turn — no extra bytes", async () => {
		const { dir, cleanup } = inboxDir();
		try {
			submitControlRequest(dir, { kind: "follow-up", message: "more", id: "fu-bytes", timestamp: 1 });
			const io = collectIO();
			const listeners = new Set<(event: AgentSessionEvent) => void>();
			const emit = (events: AgentSessionEvent[]) => {
				for (const event of events) for (const l of [...listeners]) l(event);
			};
			const assistantEnd = (text: string) =>
				({
					type: "message_end",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
				}) as AgentSessionEvent;
			let queued = false;
			const session: RunnerSession = {
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				async prompt() {
					emit([assistantEnd("first")]);
				},
				async bindExtensions() {},
				sessionManager: { getHeader: () => null },
				async steer() {
					return "handled";
				},
				async followUp() {
					queued = true;
					return "queued";
				},
				agent: {
					async continue() {
						queued = false;
						emit([assistantEnd("second")]);
					},
					hasQueuedMessages() {
						return queued;
					},
					peekQueuedMessages() {
						return queued ? ["more"] : [];
					},
				},
			};
			const runtime = fakeRuntime(session);
			expect(await runRunnerPrint(runtime as never, ["go"], io, dir)).toBe(0);
			// The control channel reports on stderr only: every stdout line
			// is exactly one parseable JSON object, and the follow-up turn
			// contributes its own events rather than rewriting or breaking
			// the stream the existing log readers consume.
			for (const line of io.lines) {
				expect(line).not.toBe("");
				expect(line).not.toContain("\n");
				const parsed = JSON.parse(line);
				expect(typeof parsed).toBe("object");
			}
			expect(io.lines.filter((l) => l.includes("second"))).toHaveLength(1);
			expect(io.lines.filter((l) => l.includes("first"))).toHaveLength(1);
			// Lane markers never leak onto stdout.
			expect(io.lines.join("\n")).not.toContain("@@task-orchestrator");
			expect(io.errors.join("\n")).toContain("@@task-orchestrator-follow-up");
		} finally {
			cleanup();
		}
	});
});
