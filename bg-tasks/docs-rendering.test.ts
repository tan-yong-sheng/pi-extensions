import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Value } from "typebox/value";
import { CHAIN_GUIDELINE, DISPATCH_GUIDANCE, registerSubagent, SubagentParams } from "./subagent.ts";

// SCOPE — read this before extending.
//
// Ticket #6 is docs-and-display only: the call card shows the effective
// execution mode (inline vs background) and both tool descriptions carry
// the dispatch guidance block. Zero production behavior ships here, so
// these tests pin *registration artifacts* (captured description strings,
// rendered call text) — not dispatch behavior, which #4/#5 already cover.
//
// The Text/component shape of renderCall output is read off the live TUI:
// render(width) returns string[]; identity theme.fg functions keep the
// assertions on plain text.

type CapturedTool = {
	name: string;
	description: string;
	promptGuidelines?: string[];
	renderCall: (args: any, theme: any, context: any) => { render: (width: number) => string[] };
};

function captureRegistrations(register: (pi: any) => void): CapturedTool[] {
	const tools: CapturedTool[] = [];
	register({ registerTool: (tool: CapturedTool) => tools.push(tool) });
	return tools;
}

const identityTheme = {
	bold: (s: string) => s,
	fg: (_color: string, s: string) => s,
};

describe("shared chains++ guideline (C4)", () => {
	test("both tools' guidelines carry the CHAIN_GUIDELINE core verbatim", async () => {
		// C4: the ordering/fan-in rule both tools teach lives once in
		// CHAIN_GUIDELINE; each tool appends its own example tail.
		// Pin verbatim inclusion so the shared core cannot drift.
		const [subagent] = captureRegistrations(registerSubagent);
		const subGuide = (subagent!.promptGuidelines ?? []).join("\n");
		expect(subGuide).toContain(CHAIN_GUIDELINE);
		expect(subGuide).toContain("N worker subagents");

		const index = await import("./index.ts");
		const tools: CapturedTool[] = [];
		(index.default as (pi: any) => void)({
			registerTool: (tool: CapturedTool) => tools.push(tool),
			registerCommand: () => {},
			on: () => {},
		});
		const bgGuide = (tools.find((t) => t.name === "bg_task")!.promptGuidelines ?? []).join("\n");
		expect(bgGuide).toContain(CHAIN_GUIDELINE);
		expect(bgGuide).toContain("N silent scouts in one block (onCompletion silent, fireAndForget:true");
	});
});

describe("tool guidance block (#6)", () => {
	test("subagent description carries the full DISPATCH_GUIDANCE block", () => {
		const [subagent] = captureRegistrations(registerSubagent);
		expect(subagent!.name).toBe("subagent");
		expect(subagent!.description).toContain(DISPATCH_GUIDANCE);
	});

	test("bg_task registration carries the same block (verbatim, not paraphrased)", async () => {
		// index.ts is import-safe under plain bun (verified: default export
		// is a function; no top-level host access). The fake pi only needs
		// registerTool + the lifecycle hooks the default export touches.
		const index = await import("./index.ts");
		const tools: CapturedTool[] = [];
		const calls: string[] = [];
		const fakePi = {
			registerTool: (tool: CapturedTool) => tools.push(tool),
			registerCommand: () => {},
			on: (event: string) => calls.push(event),
		};
		(index.default as (pi: any) => void)(fakePi);
		const bgTask = tools.find((t) => t.name === "bg_task");
		expect(bgTask).toBeDefined();
		expect(bgTask!.description).toContain(DISPATCH_GUIDANCE);
		// Same block in both tools: one source of truth, no drift.
		const [subagent] = captureRegistrations(registerSubagent);
		expect(bgTask!.description).toContain(subagent!.description.slice(subagent!.description.indexOf("Ordering:")));
	});
});

describe("call-card mode rendering (#6)", () => {
	test("subagent card shows [inline] for blocking agents, [background] otherwise", () => {
		// Isolated cwd + project scope: `user` scope reads the real
		// ~/.pi/agent/agents dir, where a local scout.md would flip
		// these (same isolation as resolveCallMode tests in
		// subagent.test.ts). Empty temp dir resolves builtins only.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-render-"));
		try {
			const [subagent] = captureRegistrations(registerSubagent);
			const render = (args: any) =>
				subagent!.renderCall({ agentScope: "project", ...args }, identityTheme, { cwd: dir }).render(120).join("\n");
			expect(render({ agent: "scout", task: "recon the auth flow" })).toContain("[inline]");
			expect(render({ agent: "planner", task: "plan the migration" })).toContain("[inline]");
			expect(render({ agent: "worker", task: "implement the plan" })).toContain("[background]");
			// Explicit per-call flag wins both ways (mirrors resolveExecutionMode).
			expect(render({ agent: "scout", task: "t", background: true })).toContain("[background]");
			expect(render({ agent: "worker", task: "t", background: false })).toContain("[inline]");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("bg_task card shows [background] on start, nothing extra on reads", async () => {
		const index = await import("./index.ts");
		const tools: CapturedTool[] = [];
		const fakePi = {
			registerTool: (tool: CapturedTool) => tools.push(tool),
			registerCommand: () => {},
			on: () => {},
		};
		(index.default as (pi: any) => void)(fakePi);
		const bgTask = tools.find((t) => t.name === "bg_task")!;
		const render = (args: any) =>
			bgTask.renderCall(args, identityTheme, {}).render(120).join("\n");
		expect(render({ action: "start", command: "bun test" })).toContain("[background]");
		expect(render({ action: "status", id: "pueue:3" })).not.toContain("[background]");
		expect(render({ action: "list" })).not.toContain("[background]");
	});
});

describe("receipt mode marker (#3 US6)", () => {
	test("background subagent receipt states its mode", async () => {
		// #3 US6: the receipt states which mode ran. The inline path
		// returns the agent output directly; the background path marks
		// the queued receipt [background] (mirrors the call card).
		// Pinned on source (not dispatch): execute() needs a live Pueue
		// daemon + host ctx, so a behavioral pin belongs in a probe,
		// not this registration-artifact suite — the marker string is
		// the contract, and the branch is covered by the OCR-verified
		// mutation (removing [background] fails this test).
		const src = await Bun.file(new URL("./subagent.ts", import.meta.url)).text();
		expect(src).toContain("Queued ${bg.taskId} [background]");
	});
});

describe("standalone-silent rule (#7)", () => {
	test("DISPATCH_GUIDANCE states the standalone-silent confirmation rule", () => {
		// Both tool descriptions carry the block verbatim (pinned above),
		// so pinning the wording once covers both tools.
		expect(DISPATCH_GUIDANCE).toContain("fireAndForget");
		expect(DISPATCH_GUIDANCE).toContain("Standalone-silent limit");
	});

	test("both tool schemas reject notify: only silent|follow-up are LLM-fillable", async () => {
		// `notify` is decode-only legacy (like `hold`): old daemon labels
		// and retained blobs still parse + render, but new dispatches can
		// never emit it — the schema refuses it before execute() runs.
		expect(Value.Check(SubagentParams, { task: "t", onCompletion: "notify" })).toBe(false);
		expect(Value.Check(SubagentParams, { task: "t", onCompletion: "silent" })).toBe(true);
		expect(Value.Check(SubagentParams, { task: "t", onCompletion: "follow-up" })).toBe(true);
		expect(Value.Check(SubagentParams, { task: "t" })).toBe(true);

		const index = await import("./index.ts");
		const tools: Array<{ name: string; parameters: any }> = [];
		(index.default as (pi: any) => void)({
			registerTool: (tool: { name: string; parameters: any }) => tools.push(tool),
			registerCommand: () => {},
			on: () => {},
		});
		const bgParams = tools.find((t) => t.name === "bg_task")!.parameters;
		expect(Value.Check(bgParams, { action: "start", command: "echo hi", onCompletion: "notify" })).toBe(false);
		expect(Value.Check(bgParams, { action: "start", command: "echo hi", onCompletion: "silent" })).toBe(true);
		expect(Value.Check(bgParams, { action: "start", command: "echo hi", onCompletion: "follow-up" })).toBe(true);
	});

	test("both tool schemas carry an optional fireAndForget boolean (no default fill)", async () => {
		// Same no-fill contract as the background test in subagent.test.ts:
		// the host validates with Value.Convert (never fills defaults),
		// so execute() re-derives the flag via a typeof/=== guard. If the
		// schema ever gains `default: true`, Value.Default would fill it
		// and silently confirm every silent dispatch — pin against that.
		const { Value } = await import("typebox/value");
		const { SubagentParams } = await import("./subagent.ts");
		const subDefaulted = Value.Default(SubagentParams, { agent: "worker", task: "t" }) as Record<string, unknown>;
		expect("fireAndForget" in subDefaulted).toBe(false);
		expect(SubagentParams.properties.fireAndForget).toBeDefined();

		const index = await import("./index.ts");
		const tools: Array<{ name: string; parameters: any }> = [];
		(index.default as (pi: any) => void)({
			registerTool: (tool: { name: string; parameters: any }) => tools.push(tool),
			registerCommand: () => {},
			on: () => {},
		});
		const bgTask = tools.find((t) => t.name === "bg_task")!;
		expect(bgTask.parameters.properties.fireAndForget).toBeDefined();
		const bgDefaulted = Value.Default(bgTask.parameters, { action: "start", command: "echo hi" }) as Record<string, unknown>;
		expect("fireAndForget" in bgDefaulted).toBe(false);
	});
});

describe("multi-wait registration (#9)", () => {
		test("bg_task schema exposes wait with timeout and no default fill", async () => {
			// Registration artifact only: execute() needs a live daemon
			// (runPueue is a direct import, no injection seam), so the
			// orchestration paths (scope/timeout/race/partial states)
			// stay covered by live verification, same contract as the
			// receipt-mode pin above. This pins the shape the guidance
			// promises: wait exists, timeout is optional seconds.
			const index = await import("./index.ts");
			const tools: Array<{ name: string; parameters: any }> = [];
			(index.default as (pi: any) => void)({
				registerTool: (tool: { name: string; parameters: any }) => tools.push(tool),
				registerCommand: () => {},
				on: () => {},
			});
			const bgParams = tools.find((t) => t.name === "bg_task")!.parameters;
			expect(Value.Check(bgParams, { action: "wait", id: "pueue:1, pueue:2" })).toBe(true);
			expect(Value.Check(bgParams, { action: "wait" })).toBe(true);
			expect(bgParams.properties.timeout).toBeDefined();
			const defaulted = Value.Default(bgParams, { action: "wait" }) as Record<string, unknown>;
			expect("timeout" in defaulted).toBe(false);
		});
	});
