#!/usr/bin/env bun
/**
 * Deterministic proof for `bash-timeout.ts`.
 *
 * Why not a session run: the extension only fills a `timeout` the model left
 * empty, and a live model may supply its own — one observed run sent
 * `"timeout": 30` itself, which made the real session path correctly inert and
 * unprovable that time. An injected value is also invisible in the recorded
 * `tool_execution_start` args. This probe drives the registered `tool_call`
 * handler directly instead, so the contract — fill it only when absent, never
 * overwrite — is observed rather than assumed.
 *
 * Usage: PI_BASH_DEFAULT_TIMEOUT=7 bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
 * Exit codes: 0 pass, 1 assertion failed, 2 the extension registered no handler.
 */
import bashTimeout from "../../../../bash-timeout.ts";

type Handler = (event: unknown) => Promise<void> | void;

const handlers: Handler[] = [];
const fakePi = {
	on(name: string, handler: Handler) {
		if (name === "tool_call") handlers.push(handler);
	},
};

bashTimeout(fakePi as never);
if (handlers.length === 0) {
	console.error("FAIL: bash-timeout.ts registered no tool_call handler");
	process.exit(2);
}
const handler = handlers[0];
if (handler === undefined) {
	console.error("FAIL: no handler to drive");
	process.exit(2);
}

const configured = Number(process.env.PI_BASH_DEFAULT_TIMEOUT);
const expected = Number.isFinite(configured) && configured > 0 ? configured : 120;

const results: string[] = [];
function check(name: string, ok: boolean, detail: string): void {
	results.push(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
}

const filled: { command: string; timeout?: number } = { command: "echo hi" };
await handler({ toolName: "bash", input: filled });
check("absent timeout is filled", filled.timeout === expected, `expected ${expected}, got ${String(filled.timeout)}`);

const kept: { command: string; timeout?: number } = { command: "echo hi", timeout: 30 };
await handler({ toolName: "bash", input: kept });
check("explicit timeout is untouched", kept.timeout === 30, `expected 30, got ${String(kept.timeout)}`);

const other: { query: string; timeout?: number } = { query: "x" };
await handler({ toolName: "read", input: other });
check("non-bash calls are untouched", other.timeout === undefined, `got ${String(other.timeout)}`);

for (const line of results) console.log(line);
process.exit(results.some((line) => line.startsWith("FAIL")) ? 1 : 0);
