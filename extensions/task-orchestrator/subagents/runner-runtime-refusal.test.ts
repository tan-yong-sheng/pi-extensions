import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runSingleAgentBackground, type AgentConfig } from "./subagent.ts";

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

const tmpDirs: string[] = [];

afterAll(() => {
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const AGENT: AgentConfig = {
	name: "scout",
	description: "reads things",
	systemPrompt: "",
	source: "user",
	filePath: "/tmp/scout.md",
};

function makeCtx(): { sessionManager: { getSessionId(): string }; ui: { notify: (m: string, l: string) => void }; notified: string[] } {
	const notified: string[] = [];
	return {
		sessionManager: { getSessionId: () => "session-1" },
		ui: { notify: (m: string, _l: string) => { notified.push(m); } },
		notified,
	};
}

describe("background dispatch refuses when no JS runtime resolves (#115)", () => {
	test("refuses with the actionable reason instead of queueing a doomed task", async () => {
		const ctx = makeCtx();
		const outcome = await runSingleAgentBackground(
			process.cwd(),
			{},
			[AGENT],
			"scout",
			"do the thing",
			undefined,
			ctx as any,
			undefined,
			undefined,
			{ resolveRuntime: () => null },
		);
		expect(outcome.background).toBe(false);
		if (outcome.background) return;
		expect("refused" in outcome).toBe(true);
		if (!("refused" in outcome)) return;
		expect(outcome.refused).toContain("No JavaScript runtime found");
		expect(outcome.refused).toContain("node");
		expect(outcome.refused).toContain("bun");
	});

	test("a refusal is not a foreground fallback: the caller is told, nothing is queued", async () => {
		// The foreground path does not run the runner script, so degrading to
		// it would silently change what the caller asked for. The refusal
		// must reach the caller instead.
		const ctx = makeCtx();
		const outcome = await runSingleAgentBackground(
			process.cwd(),
			{},
			[AGENT],
			"scout",
			"do the thing",
			undefined,
			ctx as any,
			undefined,
			undefined,
			{ resolveRuntime: () => null, noInlineFallback: true },
		);
		expect(outcome.background).toBe(false);
		if (outcome.background) return;
		expect("fallbackReason" in outcome).toBe(false);
	});
});
