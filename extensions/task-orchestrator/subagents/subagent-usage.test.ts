import { describe, expect, test } from "bun:test";
import {
	aggregateLogUsage,
	aggregateMessages,
	isEmptyUsage,
	toUsageRecord,
	UsageSink,
	type AggregatedUsage,
} from "./subagent-usage.ts";

const usage = (over: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }> = {}) => ({
	input: 10,
	output: 20,
	cacheRead: 30,
	cacheWrite: 40,
	totalTokens: 100,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1.0 },
	...over,
});

describe("aggregateMessages", () => {
	test("sums the usage of every assistant turn", () => {
		const summary = aggregateMessages([
			{ role: "assistant", provider: "anthropic", model: "claude", usage: usage() },
			{ role: "assistant", provider: "anthropic", model: "claude", usage: usage() },
		]);
		expect(summary.turns).toBe(2);
		expect(summary.usage.input).toBe(20);
		expect(summary.usage.output).toBe(40);
		expect(summary.usage.cost.total).toBe(2);
		expect(summary.provider).toBe("anthropic");
		expect(summary.model).toBe("claude");
	});

	test("ignores non-assistant messages", () => {
		const summary = aggregateMessages([
			{ role: "user", usage: usage() },
			{ role: "assistant", usage: usage() },
		]);
		expect(summary.turns).toBe(1);
	});

	test("the last turn's totalTokens wins (context size, not a sum)", () => {
		const summary = aggregateMessages([
			{ role: "assistant", usage: usage({ totalTokens: 100 }) },
			{ role: "assistant", usage: usage({ totalTokens: 250 }) },
		]);
		expect(summary.usage.totalTokens).toBe(250);
	});

	test("an assistant message without usage is not a turn", () => {
		const summary = aggregateMessages([{ role: "assistant" }]);
		expect(summary.turns).toBe(0);
	});
});

describe("aggregateLogUsage", () => {
	test("reads the usage out of a pi --mode json event stream", () => {
		const stream = [
			JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "magpie", model: "grok/grok-4.7", usage: usage() } }),
			JSON.stringify({ type: "message_update", message: { role: "assistant", usage: usage() } }),
		].join("\n");
		const summary = aggregateLogUsage(stream);
		expect(summary?.turns).toBe(1);
		expect(summary?.usage.output).toBe(20);
		expect(summary?.model).toBe("grok/grok-4.7");
	});

	test("skips unparseable lines (pueue log starts mid-stream)", () => {
		const stream = [
			"not json at all",
			JSON.stringify({ type: "message_end", message: { role: "assistant", usage: usage() } }),
		].join("\n");
		expect(aggregateLogUsage(stream)?.turns).toBe(1);
	});

	test("a shell task's plain output has no usage", () => {
		expect(aggregateLogUsage("hello\nworld")).toBeUndefined();
		expect(aggregateLogUsage(undefined)).toBeUndefined();
	});
});

describe("UsageSink", () => {
	test("records a run's usage once", () => {
		const sink = new UsageSink();
		const summary = aggregateMessages([{ role: "assistant", provider: "p", model: "m", usage: usage() }]);
		expect(sink.record(summary, { kind: "subagent" }, "bg:7")).toBe(true);
		expect(sink.record(summary, { kind: "subagent" }, "bg:7")).toBe(false);
		expect(sink.has("bg:7")).toBe(true);
	});

	test("a run that spent nothing is not recorded", () => {
		const sink = new UsageSink();
		expect(sink.record(undefined, { kind: "subagent" }, "bg:8")).toBe(false);
		expect(sink.has("bg:8")).toBe(false);
	});
});

describe("toUsageRecord", () => {
	test("builds the record pi.appendUsage takes", () => {
		const summary = aggregateMessages([{ role: "assistant", provider: "anthropic", model: "claude", usage: usage() }]);
		const record = toUsageRecord(summary, { kind: "subagent", note: "scout" });
		expect(record?.kind).toBe("subagent");
		expect(record?.provider).toBe("anthropic");
		expect(record?.model).toBe("claude");
		expect(record?.note).toBe("scout");
		expect(record?.usage.cost.total).toBe(1);
	});

	test("a run that spent nothing records nothing", () => {
		const empty: AggregatedUsage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		expect(isEmptyUsage(empty)).toBe(true);
		expect(toUsageRecord({ provider: "p", model: "m", usage: empty, turns: 1 }, { kind: "subagent" })).toBeUndefined();
		expect(toUsageRecord(undefined, { kind: "subagent" })).toBeUndefined();
	});

	test("an unknown provider falls back rather than dropping the usage", () => {
		const summary = aggregateMessages([{ role: "assistant", usage: usage() }]);
		const record = toUsageRecord(summary, { kind: "subagent" });
		expect(record?.provider).toBe("unknown");
		expect(record?.model).toBe("unknown");
	});
});
