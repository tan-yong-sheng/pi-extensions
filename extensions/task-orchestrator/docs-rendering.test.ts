import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Static } from "typebox";
import { Value } from "typebox/value";
import { CHAIN_GUIDELINE, DISPATCH_GUIDANCE, registerSubagent, SubagentParams } from "./subagents/subagent.ts";
import { CARD_HEADER_CHARS } from "./subagents/inbox-action.ts";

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
//
// The control-channel card cases added later belong here: they pin
// RENDERED call text, which is this file's scope. The helpers the card
// and execute() share are unit-tested in subagents/inbox-action.test.ts,
// next to the code they live in.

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
		expect(bgGuide).toContain("N follow-up scouts in one block (first stage — standalone silent is refused)");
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
		const src = await Bun.file(new URL("./subagents/subagent.ts", import.meta.url)).text();
		expect(src).toContain("Queued ${bg.taskId} [background]");
	});
});

describe("chain-only silent rule (#7 strict)", () => {
	test("DISPATCH_GUIDANCE states the chain-only rule (no confirmation param)", () => {
		// Both tool descriptions carry the block verbatim (pinned above),
		// so pinning the wording once covers both tools.
		expect(DISPATCH_GUIDANCE).toContain("Chain-only silent");
		expect(DISPATCH_GUIDANCE).not.toContain("fireAndForget");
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

	test("neither tool schema exposes fireAndForget (chain-only, no bypass)", async () => {
		// Strict chain-only: no confirmation param exists to bypass the
		// plan refusal. If either schema ever regrows it, this fails.
		const { SubagentParams } = await import("./subagents/subagent.ts");
		expect("fireAndForget" in SubagentParams.properties).toBe(false);

		const index = await import("./index.ts");
		const tools: Array<{ name: string; parameters: any }> = [];
		(index.default as (pi: any) => void)({
			registerTool: (tool: { name: string; parameters: any }) => tools.push(tool),
			registerCommand: () => {},
			on: () => {},
		});
		const bgTask = tools.find((t) => t.name === "bg_task")!;
		expect("fireAndForget" in bgTask.parameters.properties).toBe(false);
	});
});

// #10 display-fidelity contract (umbrella, append-only, US1-15): every
// user-supplied behavior-changing param renders on the call card when
// supplied and is omitted when absent. Same seam as #6 (identity theme,
// fake pi, rendered text only, no live daemon, no Pi host). US16-18
// (chain graph / exactly-once / vanished pins) are OUT OF SCOPE.

describe("display fidelity (#10 US1-15)", () => {
		async function renderBgTask(args: any): Promise<string> {
			const index = await import("./index.ts");
			const tools: CapturedTool[] = [];
			(index.default as (pi: any) => void)({
				registerTool: (tool: CapturedTool) => tools.push(tool),
				registerCommand: () => {},
				on: () => {},
			});
			const bgTask = tools.find((t) => t.name === "bg_task")!;
			return bgTask.renderCall(args, identityTheme, {}).render(120).join("\n");
		}

		test("US1: wait card shows the timeout when supplied", async () => {
			expect(await renderBgTask({ action: "wait", id: "pueue:1", timeout: 60 })).toContain("timeout=60");
		});

		test("US2: wait card omits the timeout when absent", async () => {
			expect(await renderBgTask({ action: "wait", id: "pueue:1" })).not.toContain("timeout=");
		});

		test("US3: status card shows the log depth when requested", async () => {
			expect(await renderBgTask({ action: "status", id: "pueue:3", logLines: 50 })).toContain("logLines=50");
			expect(await renderBgTask({ action: "status", id: "pueue:3", logLines: "all" })).toContain("logLines=all");
			expect(await renderBgTask({ action: "status", id: "pueue:3" })).not.toContain("logLines=");
		});

		test("US4: start card shows the scheduling priority when passed", async () => {
			expect(await renderBgTask({ action: "start", command: "bun test", priority: 80 })).toContain("priority=80");
			// Boundary: 0 is a valid priority (schema minimum) — a future
			// truthiness refactor (`args.priority ? ...`) would drop it.
			expect(await renderBgTask({ action: "start", command: "bun test", priority: 0 })).toContain("priority=0");
			expect(await renderBgTask({ action: "start", command: "bun test" })).not.toContain("priority=");
		});

		test("US5: start card shows the one-shot delay when passed", async () => {
			expect(await renderBgTask({ action: "start", command: "bun test", delay: "10 seconds" })).toContain("delay=10 seconds");
			expect(await renderBgTask({ action: "start", command: "bun test" })).not.toContain("delay=");
		});

		test("US6: start card shows the worktree location when passed", async () => {
			expect(await renderBgTask({ action: "start", command: "bun test", worktree: "/tmp/wt-feature" })).toContain("worktree=/tmp/wt-feature");
			expect(await renderBgTask({ action: "start", command: "bun test" })).not.toContain("worktree=");
		});

		test("US7/US8: [background] stays on start, stays off reads", async () => {
			expect(await renderBgTask({ action: "start", command: "bun test" })).toContain("[background]");
			expect(await renderBgTask({ action: "status", id: "pueue:3" })).not.toContain("[background]");
			expect(await renderBgTask({ action: "wait", id: "pueue:1", timeout: 60 })).not.toContain("[background]");
			expect(await renderBgTask({ action: "list" })).not.toContain("[background]");
		});

		test("US9: long card values stay on one physical line", async () => {
				const longCommand = `${"x".repeat(200)}\nsecond line that must not tear the row`;
				const card = await renderBgTask({ action: "start", command: longCommand });
				expect(card.split("\n").length).toBe(1);
				expect(card).toContain("(+");
				const longWorktree = `/tmp/${"w".repeat(200)}\nsecond line that must not tear the row`;
				const wtCard = await renderBgTask({ action: "start", command: "bun test", worktree: longWorktree });
				expect(wtCard.split("\n").length).toBe(1);
			});

		test("US10/US11/US12/US13: card renders declared params only — daemon/host-shaped extras never leak", async () => {
			// Behavioral pin for the seam contract (append-only cases here,
			// one shared helper, no daemon/host, rendered text only): even
			// when the args object carries daemon/host-shaped extras, only
			// declared card params reach the visible text.
			const card = await renderBgTask({
				action: "status",
				id: "pueue:3",
				daemon: "DAEMON_MARKER_NEVER_RENDERED",
				host: "HOST_MARKER_NEVER_RENDERED",
				sessionId: "SESSION_MARKER_NEVER_RENDERED",
			});
			expect(card).toContain("id=pueue:3");
			expect(card).not.toContain("DAEMON_MARKER_NEVER_RENDERED");
			expect(card).not.toContain("HOST_MARKER_NEVER_RENDERED");
			expect(card).not.toContain("SESSION_MARKER_NEVER_RENDERED");
		});

		test("US14: shared dispatch guidance stays verbatim on both tools", async () => {
				const [subagent] = captureRegistrations(registerSubagent);
				expect(subagent!.description).toContain(DISPATCH_GUIDANCE);
				const index = await import("./index.ts");
				const tools: CapturedTool[] = [];
				(index.default as (pi: any) => void)({
					registerTool: (tool: CapturedTool) => tools.push(tool),
					registerCommand: () => {},
					on: () => {},
				});
				const bgTask = tools.find((t) => t.name === "bg_task")!;
				expect(bgTask!.description).toContain(DISPATCH_GUIDANCE);
			});

		test("US15: chain-only silent rule stays visible in the guidance", () => {
			expect(DISPATCH_GUIDANCE).toContain("Chain-only silent");
				expect(Value.Check(SubagentParams, { task: "t", onCompletion: "silent" })).toBe(true);
			});
	});

// Control-channel call card. The defect: a steer/follow-up call rendered
// the DISPATCH form — `agent: ...`, `model: inherit` — and showed neither
// the op nor the message, so a control call and a dispatch were
// indistinguishable on screen, and the dispatch-only params advertised
// capabilities the control call does not have.

/** The card fields these cases exercise.
 *
 * Derived from the tool's own schema, so a renamed or removed parameter
 * is a compile error here rather than a silently-unchecked case. Every
 * field is optional: these cases exercise the card, not the schema.
 *
 * Two fields are widened past the schema on purpose. `op` is an enum in
 * the schema, but the card must render an op the schema refuses, and
 * `agentInline` is a nested object the card reads but never renders. */
type ControlCardArgs = Omit<Partial<Static<typeof SubagentParams>>, "op" | "agentInline" | "id"> & {
	op?: string;
	id?: unknown;
	agentInline?: { name?: string; model?: string };
};

describe("control-channel call card", () => {
	function renderSubagent(args: ControlCardArgs): string {
		const [subagent] = captureRegistrations(registerSubagent);
		return subagent!.renderCall(args, identityTheme, { cwd: "/tmp" }).render(120).join("\n");
	}

	test("a steer card names the target, the op, and the message", () => {
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "use the raw SQL builder" });
		expect(card).toContain("id=pueue:42");
		expect(card).toContain("op=steer");
		expect(card).toContain("use the raw SQL builder");
	});

	test("a control card never shows the dispatch-only params", () => {
		// ADR-0005: a parameter that cannot act must not be advertised.
		// A control call acts on none of agent/task/model/thinking/wake/
		// after/on-done/scope/confirm/mode — every field the dispatch
		// branch formats.
		const card = renderSubagent({
			id: "pueue:42",
			op: "steer",
			message: "use the raw SQL builder",
			agent: "scout",
			task: "ignored dispatch task",
			model: "provider/model",
			thinkingLevel: "high",
			onCompletion: "silent",
			after: "pueue:1",
			completionInstruction: "ignored on-done instruction",
			agentScope: "project",
			confirmProjectAgents: false,
			background: true,
			agentInline: { name: "inline-agent", model: "inline/provider" },
		});
		expect(card).not.toContain("model:");
		expect(card).not.toContain("thinking:");
		expect(card).not.toContain("wake:");
		expect(card).not.toContain("after:");
		expect(card).not.toContain("on-done:");
		expect(card).not.toContain("scope:");
		expect(card).not.toContain("confirm:");
		expect(card).not.toContain("[background]");
		expect(card).not.toContain("[inline]");
		expect(card).not.toContain("scout");
		expect(card).not.toContain("ignored dispatch task");
		// The VALUES too, not just their labels: a regression that renders
		// the value without the label would slip past the label checks.
		expect(card).not.toContain("provider/model");
		expect(card).not.toContain("high");
		expect(card).not.toContain("silent");
		expect(card).not.toContain("pueue:1");
		expect(card).not.toContain("ignored on-done instruction");
		expect(card).not.toContain("project");
		expect(card).not.toContain("inline-agent");
		expect(card).not.toContain("inline/provider");
	});

	test("every op renders its own name", () => {
		expect(renderSubagent({ id: "pueue:42", op: "read" })).toContain("op=read");
		expect(renderSubagent({ id: "pueue:42", op: "steer", message: "m" })).toContain("op=steer");
		expect(renderSubagent({ id: "pueue:42", op: "followup", message: "m" })).toContain("op=followup");
		expect(renderSubagent({ id: "pueue:42", op: "close" })).toContain("op=close");
	});

	test("an absent op defaults to read, matching execute()", () => {
		// parseInboxOp maps an absent op to read; the card must not print
		// an empty op=.
		const card = renderSubagent({ id: "pueue:42" });
		expect(card).toContain("op=read");
		expect(card).not.toContain("op= ");
	});

	test("read and close show no message line — the op takes none", () => {
		// execute() ignores a message on read/close, so showing one would
		// display a payload that never lands.
		const read = renderSubagent({ id: "pueue:42", op: "read", message: "ignored" });
		expect(read).not.toContain("ignored");
		const close = renderSubagent({ id: "pueue:42", op: "close", message: "ignored" });
		expect(close).not.toContain("ignored");
	});

	test("a dispatch card is unchanged by the control branch", () => {
		const card = renderSubagent({ agent: "scout", task: "recon the auth flow" });
		expect(card).toContain("subagent scout");
		expect(card).toContain("recon the auth flow");
		expect(card).toContain("model: inherit");
		expect(card).not.toContain("op=");
		expect(card).not.toContain("inbox");
	});

	test("a control card stays on one physical line per row", () => {
		// A newline inside a card row tears the TUI grid, so a multi-line
		// message collapses to its first line.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "first line\nsecond line" });
		expect(card.split("\n").length).toBe(2);
		expect(card).toContain("first line");
		expect(card).not.toContain("second line");
	});

	test("terminal escapes in the message never reach the card", () => {
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "safe\x1b[31mred\x1b[0m" });
		expect(card).not.toContain("\x1b");
		expect(card).toContain("safered");
	});

	test("terminal escapes in the id never reach the card", () => {
		// The id is LLM-supplied text reaching a TUI display sink, so it
		// is stripped for display while the raw id still addresses the
		// task. A control sequence here would otherwise repaint or
		// reposition the card.
		const card = renderSubagent({ id: "pueue:\x1b[31m42\x1b[0m", op: "steer", message: "m" });
		expect(card).not.toContain("\x1b");
		expect(card).toContain("id=pueue:42");
	});

	test("a newline in the id or op cannot tear the card into extra rows", () => {
		// stripTerminalEscapes keeps \n, \r and \t by design (they are
		// legitimate in task text), so the card must flatten them itself.
		// A newline here would push a second row into the TUI grid and
		// a CR would return the cursor to the row start.
		const card = renderSubagent({ id: "pueue:42\nEVIL ROW", op: "steer", message: "m" });
		expect(card.split("\n").length).toBe(2);
		expect(card).not.toContain("EVIL ROW\n");
		expect(card).toContain("id=pueue:42 EVIL ROW");
		// A newline in the op makes it an unknown op, so no message row
		// renders and the card stays a single row.
		const op = renderSubagent({ id: "pueue:42", op: "steer\nEVIL ROW", message: "m" });
		expect(op.split("\n").length).toBe(1);
		expect(op).toContain("op=steer EVIL ROW");
	});

	test("a CR or tab in the card values is flattened away", () => {
		// \r moves the cursor to the row start and \t shifts the rest of
		// the row; displayText() folds both to spaces so neither can
		// reposition the card.
		const card = renderSubagent({ id: "pueue:42\r\tEVIL", op: "steer", message: "m\r\tx" });
		expect(card.split("\n").length).toBe(2);
		expect(card).not.toContain("\r");
		expect(card).not.toContain("\t");
		expect(card).toContain("id=pueue:42 EVIL");
		// The message is flattened too, so its content survives as text.
		expect(card).toContain("m x");
	});

	test("escapes and CR/tab in the op are flattened away", () => {
		// The op is rendered through the same field path as the id, so a
		// control sequence or a CR in it cannot repaint the card.
		const card = renderSubagent({ id: "pueue:42", op: "st\x1b[31meer\r\tX", message: "m" });
		expect(card).not.toContain("\x1b");
		expect(card).not.toContain("\r");
		expect(card).not.toContain("\t");
		expect(card).toContain("op=steer X");
	});

	test("a long id or op is truncated to fit its field budget", () => {
		// displayField() bounds an identifier the way firstLineSummary
		// bounds the message; without it a long id would push the card
		// past the terminal width.
		const card = renderSubagent({ id: "p".repeat(200), op: "steer", message: "m" });
		expect(card).toContain("…");
		expect(card).not.toContain("p".repeat(100));
		const op = renderSubagent({ id: "pueue:42", op: "o".repeat(200), message: "m" });
		expect(op).toContain("…");
		expect(op).not.toContain("o".repeat(100));
	});

	test("the header stays on one row however long the id and op are", () => {
		// The id and op have independent budgets, so together they could
		// overflow a terminal row — and Text wraps an overflowing row, so
		// the card would gain a row it did not intend. The header is
		// bounded as a whole.
		for (const width of [80, 120]) {
			const card = renderSubagent({ id: "p".repeat(300), op: "steer", message: "m" });
			const header = card.split("\n")[0]!;
			expect(header.trimEnd().length).toBeLessThanOrEqual(width);
		}
	});

	test("the id budget boundary is exact: the header budget is used in full", () => {
		// The id budget is derived from the header budget, so an id long
		// enough to hit it fills the header exactly. A short id is not
		// truncated at all.
		const long = renderSubagent({ id: "p".repeat(300), op: "steer", message: "m" });
		expect(long.split("\n")[0]!.trimEnd().length).toBe(CARD_HEADER_CHARS);
		expect(long).toContain("…");
		const short = renderSubagent({ id: "p".repeat(20), op: "steer", message: "m" });
		expect(short).not.toContain("…");
		expect(short).toContain("p".repeat(20));
	});

	test("the message budget boundary is exact: 60 fits, 61 is cut", () => {
		// CARD_MESSAGE_CHARS is 60, with the same boundary as the field
		// budget: 60 chars fit, 61 are cut to 59 plus the ellipsis.
		const fits = renderSubagent({ id: "pueue:42", op: "steer", message: "x".repeat(60) });
		expect(fits).toContain("x".repeat(60));
		expect(fits).not.toContain("…");
		const cut = renderSubagent({ id: "pueue:42", op: "steer", message: "x".repeat(61) });
		expect(cut).toContain("x".repeat(59));
		expect(cut).toContain("…");
		expect(cut).not.toContain("x".repeat(60));
	});

	test("a message with leading blank lines shows its first non-empty line", () => {
		// firstLineSummary skips blank leading lines and reports the
		// dropped count, so a leading newline does not render an empty
		// preview row.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "\nsecond line" });
		expect(card).toContain("second line");
		expect(card).toContain("(+1 lines)");
		const blank = renderSubagent({ id: "pueue:42", op: "steer", message: "   \nsecond line" });
		expect(blank).toContain("second line");
		expect(blank.split("\n").length).toBe(2);
	});

	test("a blank or whitespace-only id renders the dispatch card", () => {
		// The dispatch fields are supplied and asserted POSITIVELY: a
		// negative-only assertion would also pass against a card that
		// rendered nothing at all.
		//
		// This pins the RENDERING only. The execution decision is pinned
		// by the controlTargetId test in inbox-action.test.ts, which
		// asserts the same helper execute() branches on.
		for (const blankId of ["", "   "]) {
			const card = renderSubagent({ id: blankId, op: "steer", message: "m", agent: "scout", task: "recon" });
			expect(card).toContain("subagent scout");
			expect(card).toContain("recon");
			expect(card).toContain("model: inherit");
			expect(card).not.toContain("inbox");
			expect(card).not.toContain("op=");
		}
	});

	test("a blank message on steer omits the second line", () => {
		// execute() refuses a steer with no message, so the card shows
		// the op without an empty preview row.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "   " });
		expect(card).toContain("op=steer");
		expect(card.split("\n").length).toBe(1);
	});

	test("a blank message on followup omits the second line too", () => {
		// followup carries a message exactly like steer, so it suppresses
		// a blank preview the same way.
		const card = renderSubagent({ id: "pueue:42", op: "followup", message: "   " });
		expect(card).toContain("op=followup");
		expect(card.split("\n").length).toBe(1);
	});

	test("a message of only escape sequences omits the second line", () => {
		// The raw message is non-empty, but it formats to nothing. The
		// card must not leave a trailing blank preview row behind.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "\x1b[31m   \x1b[0m" });
		expect(card).toContain("op=steer");
		expect(card.split("\n").length).toBe(1);
		expect(card).not.toContain("\x1b");
	});

	test("a message of only blank lines omits the second line", () => {
		// A message of blank lines has no first line to show, but
		// firstLineSummary would report the dropped count as
		// " (+N lines)" — a stray row for a message execute() refuses.
		for (const blank of ["\n\n", "   \n  ", "\x1b[31m\n\x1b[0m\n"]) {
			const card = renderSubagent({ id: "pueue:42", op: "steer", message: blank });
			expect(card.split("\n").length).toBe(1);
			expect(card).not.toContain("lines)");
		}
	});

	test("a truncated id never splits a grapheme cluster", () => {
		// A code-unit cut can land inside an astral pair, a base
		// character and its combining mark, or a ZWJ emoji sequence, and
		// the card would show a broken character. The visible id must
		// therefore be exactly one of the cluster-aligned prefixes of
		// the source — never a prefix that ends mid-cluster.
		const clusterPrefixes = (value: string): string[] => {
			const prefixes: string[] = [];
			let current = "";
			for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
				current += segment;
				prefixes.push(current);
			}
			return prefixes;
		};
		for (const source of ["e\u0301".repeat(60), "\u{1F469}\u200D\u{1F4BB}".repeat(30)]) {
			const card = renderSubagent({ id: source, op: "steer", message: "m" });
			expect(card).toContain("…");
			const shown = card.split("\n")[0]!.match(/id=(.*) op=/)?.[1] ?? "";
			const visible = shown.endsWith("…") ? shown.slice(0, -1) : shown;
			expect(clusterPrefixes(source)).toContain(visible);
		}
	});

	test("a long single-line message is truncated to keep the card two rows", () => {
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "x".repeat(200) });
		expect(card.split("\n").length).toBe(2);
		expect(card).toContain("…");
		// The body is cut to the 60-char budget, so the full 200-char
		// payload cannot be on the card.
		expect(card).not.toContain("x".repeat(61));
	});

	test("a truncated op never splits a grapheme cluster", () => {
		// The op field is cut by the same grapheme-aware path as the id:
		// a code-unit cut can land inside a combining mark or a ZWJ
		// sequence, and the header would show a broken character.
		const clusterPrefixes = (value: string): string[] => {
			const prefixes: string[] = [];
			let current = "";
			for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
				current += segment;
				prefixes.push(current);
			}
			return prefixes;
		};
		for (const source of ["e\u0301".repeat(60), "\u{1F469}\u200D\u{1F4BB}".repeat(30)]) {
			const card = renderSubagent({ id: "pueue:42", op: source });
			const shown = card.split("\n")[0]!.trim().match(/ op=(.*)$/)?.[1] ?? "";
			const visible = shown.endsWith("…") ? shown.slice(0, -1) : shown;
			expect(clusterPrefixes(source)).toContain(visible);
		}
	});

	test("a truncated message never splits a grapheme cluster", () => {
		// The message preview is cut by firstLineSummary, which the
		// overlay also uses — the cut must fall between whole clusters,
		// not inside a combining mark or a ZWJ emoji sequence.
		const clusterPrefixes = (value: string): string[] => {
			const prefixes: string[] = [];
			let current = "";
			for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)) {
				current += segment;
				prefixes.push(current);
			}
			return prefixes;
		};
		for (const source of ["e\u0301".repeat(60), "\u{1F469}\u200D\u{1F4BB}".repeat(30)]) {
			const card = renderSubagent({ id: "pueue:42", op: "steer", message: source });
			const row = (card.split("\n")[1] ?? "").trim();
			const visible = row.replace(/^ {2}/, "").replace(/…$/, "");
			expect(clusterPrefixes(source)).toContain(visible);
		}
	});

	test("an empty op renders no trailing empty op= field", () => {
		// parseInboxOp refuses a blank op, so "op=" with nothing after
		// it is noise on the card — and a trailing " op=" makes the
		// header look like it lost a value.
		for (const op of ["", "   "]) {
			const card = renderSubagent({ id: "pueue:42", op });
			expect(card.split("\n")[0]).not.toContain("op=");
			expect(card).toContain("id=pueue:42");
		}
	});

	test("an id of only escape sequences renders no dangling id= field", () => {
		// The id is sanitized for display but ADDRESSED raw, so an id
		// made only of escapes addresses nothing yet sanitizes to an
		// empty string. Rendering "id=" with nothing after it would
		// show a field that lost its value.
		const card = renderSubagent({ id: "\u001b[31m\u001b[0m", op: "steer" });
		expect(card.split("\n")[0]).not.toContain("id=");
		expect(card).toContain("op=steer");
	});

	test("a non-string id renders no id= field", () => {
		// controlTargetId() returns undefined for a non-string id, so
		// the call is not a control call at all — the dispatch card
		// renders instead of a control card with a broken field.
		for (const id of [42, true, {}, []]) {
			const card = renderSubagent({ id, op: "steer", message: "m" });
			expect(card).not.toContain("inbox");
			expect(card).not.toContain("id=");
		}
	});

	test("an unknown op still renders, so the card shows what was attempted", () => {
		const card = renderSubagent({ id: "pueue:42", op: "bogus" });
		expect(card).toContain("subagent inbox");
		expect(card).toContain("id=pueue:42");
		expect(card).toContain("op=bogus");
		expect(card.split("\n").length).toBe(1);
	});

	test("an omitted message on steer omits the second line", () => {
		// No message field at all: the card must not render an empty
		// preview row or the text "undefined".
		const card = renderSubagent({ id: "pueue:42", op: "steer" });
		expect(card).toContain("op=steer");
		expect(card.split("\n").length).toBe(1);
		expect(card).not.toContain("undefined");
	});

	test("a message on an unknown op renders no message row", () => {
		// Only steer and followup carry a message. An unknown op shows
		// what was attempted and nothing else, so a supplied message is
		// not displayed.
		const card = renderSubagent({ id: "pueue:42", op: "bogus", message: "ignored" });
		expect(card).toContain("op=bogus");
		expect(card).not.toContain("ignored");
		expect(card.split("\n").length).toBe(1);
	});

	test("a non-string op falls back to read, as parseInboxOp does", () => {
		// The schema only admits the four ops, but the card reads a
		// runtime value, and a non-string must not print "op=123" for an
		// op the schema refuses. It falls back to read, matching
		// parseInboxOp.
		const card = renderSubagent({ id: "pueue:42", op: 123 as unknown as string });
		expect(card).toContain("op=read");
		expect(card).not.toContain("123");
	});

	test("a non-string message renders no preview row", () => {
		// A non-string message is not text to preview, so the card shows
		// the op alone.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: 123 as unknown as string });
		expect(card).toContain("op=steer");
		expect(card.split("\n").length).toBe(1);
		expect(card).not.toContain("123");
	});

	test("a multi-line message shows its first line and the dropped count", () => {
		// The message preview keeps the first line and reports how many
		// lines it dropped, so the cut is never silent.
		const card = renderSubagent({ id: "pueue:42", op: "steer", message: "first\nsecond\nthird" });
		expect(card).toContain("first");
		expect(card).toContain("(+2 lines)");
		expect(card).not.toContain("second");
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
