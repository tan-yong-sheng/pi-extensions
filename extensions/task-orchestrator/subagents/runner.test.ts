import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	buildRunnerPlan,
	projectEvent,
	resolveRunnerProjectTrust,
	runRunnerPrint,
	RunnerUsageError,
	type RunnerIO,
	type RunnerSession,
} from "./runner.ts";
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
