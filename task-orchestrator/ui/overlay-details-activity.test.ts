import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildDetailsRows, BODY_MAX_CHARS, DEEP_OUTPUT_MAX_CHARS, type DetailsInput } from "./overlay-details.ts";

/**
 * The activity list: a subagent's log is a `pi --mode json` event stream, and
 * Details shows one `→` row per action instead of the JSON. These assertions
 * pin the shape the inline subagent card uses, because the whole point of the
 * change is that the two surfaces agree.
 */

// Identity theme: assert wording and layout, not colour.
const theme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
const metrics = {
	visibleWidth,
	truncate: (v: string, w: number, e: string) => (w <= 0 ? "" : v.length <= w ? v : v.slice(0, Math.max(0, w - e.length)) + e),
	wrap: (v: string, w: number) => {
		if (w <= 0) return [];
		const out: string[] = [];
		for (const line of v.split("\n")) {
			if (line.length <= w) { out.push(line); continue; }
			for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
		}
		return out;
	},
};

const NOW = "2026-10-22T00:00:00.000Z";
const task = (status: unknown, label: string, extra: Record<string, unknown> = {}) =>
	({ id: 7, group: "g", status, label, command: "echo hi", path: "/tmp", created_at: NOW, ...extra }) as never;

const input = (over: Partial<DetailsInput> = {}): DetailsInput => ({
	task: task({ Running: {} }, "pi-session:s;subagent:scout;completion:follow-up"),
	siblings: [],
	theme,
	metrics,
	width: 80,
	output: "",
	pendingReason: null,
	loading: false,
	activityMtime: undefined,
	...over,
});

const text = (rows: string[]) => rows.join("\n");
const ev = (o: unknown) => JSON.stringify(o);
const toolCall = (name: string, args: Record<string, unknown>) => ev({ type: "tool_execution_start", toolName: name, args });

describe("buildDetailsRows: the pane never shows the wire format", () => {
	test("a subagent whose window holds no tool call does NOT dump the JSONL", () => {
		// The case a user hit: the fetched window happened to hold no complete
		// tool call, so there was nothing to turn into "→" rows — and
		// the old fallback printed the raw event stream instead. The pane
		// answers with the agent's activity or with a plain statement, never
		// with the wire format.
		const stream = [
			ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } }),
			ev({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } }),
		].join("\n");
		const rows = text(buildDetailsRows(input({ output: stream })));

		expect(rows).not.toContain("message_update");
		expect(rows).not.toContain("thinking_delta");
		expect(rows).toContain("no tool activity");
	});

	test("the window is what decides, not the task state", () => {
		const stream = ev({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
		const running = text(buildDetailsRows(input({ output: stream })));
		const finished = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output: stream,
		})));

		expect(running).not.toContain("message_update");
		expect(finished).not.toContain("message_update");
	});

	test("a SHELL task still shows its raw output — it has no events to parse", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Running: {} }, "pi-session:s;completion:follow-up"),
			output: "plain command output",
		})));

		expect(rows).toContain("plain command output");
	});

	test("a huge provider error is bounded instead of flooding the pane", () => {
		// The failure leads, because it is the diagnosis — but it is log text,
		// and the body helper only WRAPS. An unbounded error message would put
		// thousands of rows in the pane on every poll tick.
		const output = [
			toolCall("bash", { command: "ls" }),
			ev({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "E".repeat(50_000) } }),
		].join("\n");
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Error" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output,
		})));

		expect(rows.length).toBeLessThan(20_000);
		expect(rows).toContain("error truncated");
	});
});

describe("buildDetailsRows: activity log", () => {
	test("a subagent's event stream renders as activity rows, not raw JSON", () => {
		const rows = text(buildDetailsRows(input({
			output: [toolCall("read", { path: "/tmp/a.ts", offset: 1, limit: 40 }), toolCall("bash", { command: "rg foo" })].join("\n"),
		})));

		expect(rows).toContain("Recent Logs");
		expect(rows).toContain("→ read /tmp/a.ts:1-40");
		expect(rows).toContain("→ $ rg foo");
		expect(rows).not.toContain("tool_execution_start");
	});

	test("the inline card and Details agree on the same tool call", () => {
		// Same formatter, same line: this is what having two copies of
		// `formatToolCall` used to jeopardise.
		const rows = text(buildDetailsRows(input({
			output: toolCall("grep", { pattern: "foo", path: "/tmp" }),
		})));

		expect(rows).toContain("→ grep /foo/ in /tmp");
	});

	test("the activity list is capped, and says how many earlier actions it dropped", () => {
		const events = Array.from({ length: 14 }, (_, i) => toolCall("bash", { command: `cmd-${i}` }));
		const rows = text(buildDetailsRows(input({ output: events.join("\n") })));

		expect(rows).toContain("… 4 earlier actions · o for all");
		// The tail is kept: the most recent work is what the user is looking at.
		expect(rows).toContain("cmd-13");
		expect(rows).not.toContain("cmd-3\n");
	});

	test("deep mode lifts the cap and drops the truncation notice", () => {
		const events = Array.from({ length: 14 }, (_, i) => toolCall("bash", { command: `cmd-${i}` }));
		const rows = text(buildDetailsRows(input({ output: events.join("\n"), deep: true })));

		expect(rows).not.toContain("earlier actions");
		expect(rows).toContain("cmd-0");
		expect(rows).toContain("cmd-13");
	});

	test("prose is previewed to three lines so it cannot bury the calls", () => {
		const prose = ["one", "two", "three", "four", "five"].join("\n");
		const rows = text(buildDetailsRows(input({
			output: ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: prose }] } }),
		})));

		expect(rows).toContain("one");
		expect(rows).toContain("three");
		expect(rows).not.toContain("four");
	});

	test("a failed run leads with the error, then the activity", () => {
		const rows = buildDetailsRows(input({
			task: task({ Done: { result: "Failed" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output: [
				toolCall("bash", { command: "curl x" }),
				ev({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider refused" } }),
			].join("\n"),
		}));

		const errorAt = rows.findIndex((r) => r.includes("provider refused"));
		const activityAt = rows.findIndex((r) => r.includes("→ $ curl x"));
		expect(errorAt).toBeGreaterThan(-1);
		expect(activityAt).toBeGreaterThan(errorAt);
	});

	test("unparseable output falls back to the raw tail rather than going blank", () => {
		const rows = text(buildDetailsRows(input({ output: "not an event stream" })));

		expect(rows).toContain("not an event stream");
	});

	test("a successful subagent with no final answer names the fallback it actually took", () => {
		// The live fixture that produced this: a task marked Success whose log
		// holds tool calls but no assistant text. Naming the raw tail while
		// showing activity rows sends the reader looking for the wrong thing.
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output: toolCall("bash", { command: "curl x" }),
		})));

		expect(rows).toContain("showing the agent's activity");
		expect(rows).not.toContain("showing the raw tail");
	});

	test("a successful subagent with no final answer AND no parseable activity names the raw tail", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output: "plain trailing text",
		})));

		expect(rows).toContain("showing the raw tail");
		expect(rows).toContain("plain trailing text");
	});

	test("a shell task's output is never parsed as activity, even when it would parse", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Running: {} }, "pi-session:s;completion:follow-up"),
			output: toolCall("bash", { command: "nope" }),
		})));

		expect(rows).toContain("tool_execution_start");
		expect(rows).not.toContain("→ $ nope");
	});

	test("a tool name carrying an OSC sequence cannot drive the terminal", () => {
		// The log is task-derived bytes. `fitStyledBody` deliberately does not
		// strip escapes (it carries the theme's own colours), so the PARSER is
		// the only thing standing between a crafted log event and the user's
		// terminal — including its title bar.
		const rows = buildDetailsRows(input({
			output: ev({
				type: "tool_execution_start",
				toolName: "\u001b]0;attacker-title\u0007",
				args: {},
			}),
		}));

		// The OSC sequence is removed WHOLE, payload included — so the row
		// shows the (now empty) tool name and nothing of the attack.
		for (const row of rows) {
			expect(row).not.toContain("\u001b");
			expect(row).not.toContain("\u0007");
			expect(row).not.toContain("attacker-title");
		}
	});

	test("a nested argument keeps its shape, like the inline card shows it", () => {
		// The inline card passes the original args, so an unknown tool's
		// fallback shows JSON.stringify(args). Dropping the nested value here
		// would make the two surfaces disagree about the same call.
		const rows = text(buildDetailsRows(input({
			output: toolCall("mysterytool", { query: { text: "x" } }),
		})));

		expect(rows).toContain("mysterytool");
		expect(rows).toContain("text");
	});

	test("activity rows carry their colour through the styled wrap", () => {
		// The regression this guards: routing activity through `fitBody` would
		// strip the escapes the rows are painted with, and the `→` marker would
		// lose its muted colour.
		const painted = { fg: (_c: string, v: string) => `\u001b[31m${v}\u001b[0m`, bold: (v: string) => v } as unknown as Theme;
		const rows = buildDetailsRows(input({ theme: painted, output: toolCall("bash", { command: "ls" }) }));
		const marker = rows.find((r) => r.includes("→"));
		expect(marker).toBeDefined();
		expect(marker!).toContain("\u001b[31m");
	});
});

describe("buildDetailsRows: activity is bounded", () => {
	// One log event can carry a megabyte of prose (a tool result echoed into a
	// message). Unbounded, that wrapped into 50,518 rows and 2.1 s per render
	// — paid on every poll tick and every keypress.
	const huge = ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "z".repeat(1_000_000) }] } });

	test("a megabyte activity item is cut, and says so", () => {
		const rows = buildDetailsRows(input({ output: huge }));

		expect(rows.length).toBeLessThan(500);
		expect(rows.join("\n")).toContain("output cut at");
	});

	test("deep mode raises the bound but still bounds it", () => {
		const rows = buildDetailsRows(input({ output: huge, deep: true }));

		// The deep bound is 100k characters — ~1,000 rows at this width, not
		// the 12,500 a megabyte would wrap into.
		expect(rows.length).toBeLessThan(2_000);
		expect(rows.join("\n")).toContain("output cut at");
	});

	test("the budget keeps the MOST RECENT work, not the oldest", () => {
		const old = ev({ type: "tool_execution_start", toolName: "bash", args: { command: "oldest-command" } });
		const recent = ev({ type: "tool_execution_start", toolName: "bash", args: { command: "newest-command" } });
		const rows = text(buildDetailsRows(input({ output: [old, huge, recent].join("\n") })));

		expect(rows).toContain("newest-command");
	});

	test("a single item larger than the budget still shows something", () => {
		const rows = text(buildDetailsRows(input({ output: huge })));

		expect(rows).toContain("z");
		expect(rows).not.toContain("No output yet");
	});
});

describe("buildDetailsRows: deep output mode", () => {
	test("a shell task's raw output is bounded shallowly by default", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"),
			output: "x".repeat(20_000),
		})));

		// The marker is a long phrase in a wrapped body, so it legitimately
		// spans rows: compare with whitespace collapsed. It also has to be
		// honest: the marker spends part of the bound, so the count it states
		// is the count that survived — never the whole bound.
		const flat = rows.replace(/\s+/g, " ");
		expect(flat).toContain("truncated: showing the last");
		expect(flat).toContain("characters of 20000");
		const stated = Number(flat.match(/showing the last (\d+) characters of 20000/)?.[1]);
		expect(stated).toBeGreaterThan(0);
		expect(stated).toBeLessThan(BODY_MAX_CHARS);
	});

	test("the bound keeps the NEWEST output, because the log is a tail", () => {
		// The fetched window is the last N lines, so the end of the text is the
		// most recent output. A head-keeping cut would show the oldest end of
		// the window and throw away what just happened.
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"),
			output: "OLDEST".padEnd(20_000, ".") + "NEWEST-OUTPUT",
		})));

		expect(rows).toContain("NEWEST-OUTPUT");
		expect(rows).not.toContain("OLDEST");
	});

	test("deep mode raises the shell bound, and still marks what it cut", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"),
			output: "x".repeat(DEEP_OUTPUT_MAX_CHARS + 5_000),
			deep: true,
		})));

		const flat = rows.replace(/\s+/g, " ");
		expect(flat).toContain("truncated: showing the last");
		expect(flat).toContain(`characters of ${DEEP_OUTPUT_MAX_CHARS + 5_000}`);
		const stated = Number(flat.match(/showing the last (\d+) characters of/)?.[1]);
		expect(stated).toBeGreaterThan(0);
		expect(stated).toBeLessThan(DEEP_OUTPUT_MAX_CHARS);
	});

	test("deep mode raises the extracted subagent answer bound", () => {
		const long = "y".repeat(12_000);
		const output = ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: long }] } });

		const shallow = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output,
		})));
		const deep = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success" } }, "pi-session:s;subagent:scout;completion:follow-up"),
			output,
			deep: true,
		})));

		expect(shallow.replace(/\s+/g, " ")).toContain("truncated: 12000 characters total");
		expect(deep).not.toContain("truncated");
	});
});
