import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	applySteerRequests,
	buildRunnerPlan,
	projectEvent,
	resolveRunnerProjectTrust,
	runRunnerPrint,
	main as runnerMain,
	RunnerUsageError,
	type RunnerIO,
	type RunnerSession,
} from "./runner.ts";
import { controlInboxClosed, listControlInbox, submitControlRequest } from "./control-inbox.ts";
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
			expect(session.steered).toEqual(["first", "second"]);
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
