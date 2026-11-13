import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runSingleAgentBackground, type AgentConfig } from "./subagent.ts";
import { findBinaryDependency } from "../../lib/binary-deps.ts";

// #115: a host with no resolvable JS runtime used to fall back to a bare
// "node", so the dispatch queued a task that failed to spawn with an opaque
// ENOENT, late and far from the cause. The dispatch now refuses, before it
// queues anything and before it writes any file.
//
// SCOPE: this covers the refusal branch only. The success branch spawns pueue
// and a real `pi` process, and this repo has no mocking framework (see
// subagent.test.ts for the same boundary) — so the refusal is what is pinned
// here, and the runtime resolution itself is pinned in
// runner-invocation.test.ts.
//
// The env var that overrides the pueue executable, read from the module
// that owns it. Typed by hand it would be one typo away from silently
// not overriding anything — and this test would then depend on the host
// having pueue installed, which is exactly the bug it guards against.
const pueueOverrideEnv = findBinaryDependency("pueue")?.envVar ?? "";
if (!pueueOverrideEnv) throw new Error("pueue dependency has no envVar override");

// HERMETIC: runSingleAgentBackground looks up pueue BEFORE it resolves the
// runtime, and getPueueBin() caches its result at module scope. Without the
// override below, this file would pass only on a machine that happens to
// have pueue installed, and a regression that dropped the runtime check
// would fall through to a real `pueue add` — queueing a live job instead of
// failing. The refusal path never executes the binary, so a dummy path is
// safe: process.execPath exists, and nothing runs it.
//
// Set at import time, not in beforeAll: the cache is filled on the first
// getPueueBin() call, and another test file in this same process may have
// already made it.
process.env[pueueOverrideEnv] ??= process.execPath;

const AGENT: AgentConfig = {
	name: "scout",
	description: "reads things",
	// A NON-EMPTY system prompt: this is what makes the agent write a
	// prompt temp file, so the refusal test can prove it did NOT.
	systemPrompt: "You are a scout.",
	source: "user",
	filePath: "/tmp/scout.md",
};

function makeCtx(): {
	sessionManager: { getSessionId(): string };
	ui: { notify: (m: string, l: "info" | "warning" | "error") => void };
	notified: string[];
} {
	const notified: string[] = [];
	return {
		sessionManager: { getSessionId: () => "session-1" },
		ui: { notify: (m: string, _l: string) => { notified.push(m); } },
		notified,
	};
}

/** The prompt temp files this dispatch would have created, if any. */
function promptDirs(): string[] {
	const root = path.join(os.tmpdir(), "pi-bg-tasks");
	try {
		return fs.readdirSync(root).filter((n) => n.startsWith("prompts-bg-"));
	} catch {
		return [];
	}
}

describe("background dispatch refuses when no JS runtime resolves (#115)", () => {
	test("refuses with the actionable reason instead of queueing a doomed task", async () => {
		const ctx = makeCtx();
		const before = promptDirs();
		const outcome = await runSingleAgentBackground(
			process.cwd(),
			{},
			[AGENT],
			"scout",
			"do the thing",
			undefined,
			ctx,
			undefined,
			undefined,
			{ runtimeOptions: { execPath: "/opt/pi/bin/pi", resolve: () => null } },
		);
		expect(outcome.background).toBe(false);
		if (outcome.background) return;
		expect("refused" in outcome).toBe(true);
		if (!("refused" in outcome)) return;
		expect(outcome.refused).toContain("No JavaScript runtime found");
		expect(outcome.refused).toContain("node");
		expect(outcome.refused).toContain("bun");
		// The no-side-effect guarantee: the refusal happens BEFORE the
		// prompt temp file is written, so no prompts-bg-* directory
		// appears. The agent above has a non-empty system prompt, so
		// without the early return a directory WOULD have been created.
		// Assert we created nothing new: every directory still present was
		// already there before. Directories removed by another concurrent
		// test are tolerated (we never delete anything).
		expect(promptDirs().every((d) => before.includes(d))).toBe(true);
	});

	test("the refusal is reported to the caller, not swallowed or double-warned", async () => {
		// The refusal is a value the CALLER reports (the subagent tool
		// returns it as an error, /subtask notifies it). This layer must
		// not notify as well — that would double-warn.
		const ctx = makeCtx();
		const outcome = await runSingleAgentBackground(
			process.cwd(),
			{},
			[AGENT],
			"scout",
			"do the thing",
			undefined,
			ctx,
			undefined,
			undefined,
			{ runtimeOptions: { execPath: "/opt/pi/bin/pi", resolve: () => null } },
		);
		expect(outcome.background).toBe(false);
		if (outcome.background) return;
		expect("refused" in outcome).toBe(true);
		expect("fallbackReason" in outcome).toBe(false);
		expect(ctx.notified).toEqual([]);
	});

	test("a refusal is a hard error even for a caller that could run inline", async () => {
		// The pueue-missing branch degrades to a foreground run when the
		// caller can do that; the runtime branch deliberately does NOT.
		// The user asked for "refuse at dispatch", and a foreground run
		// would silently drop the queue options the caller asked for. This
		// test pins that asymmetry so a future change to it is deliberate.
		const ctx = makeCtx();
		const outcome = await runSingleAgentBackground(
			process.cwd(),
			{},
			[AGENT],
			"scout",
			"do the thing",
			undefined,
			ctx,
			undefined,
			undefined,
			{ runtimeOptions: { execPath: "/opt/pi/bin/pi", resolve: () => null } },
		);
		expect(outcome.background).toBe(false);
		if (outcome.background) return;
		expect("refused" in outcome).toBe(true);
		if (!("refused" in outcome)) return;
		// Not a fallbackReason: the caller must not treat this as
		// "the queue is unavailable, run it inline instead".
		expect("fallbackReason" in outcome).toBe(false);
	});
});
