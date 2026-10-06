import { describe, expect, test } from "bun:test";
import { resolveAgentRef } from "./agent-ref.ts";

describe("resolveAgentRef", () => {
	test("exact display id resolves first, even when the name stem is ambiguous", () => {
		const tasks = [
			{ id: 1, agent: "scout" },
			{ id: 3, agent: "scout" },
		];
		expect(resolveAgentRef("agent://pueue:3", tasks)).toBe(3);
	});

	test("bare numeric body resolves like the display id", () => {
		const tasks = [{ id: 7, agent: "worker" }];
		expect(resolveAgentRef("agent://7", tasks)).toBe(7);
	});

	test("unambiguous name stem resolves to the single match", () => {
		const tasks = [
			{ id: 1, agent: "scout" },
			{ id: 2, agent: "worker" },
		];
		expect(resolveAgentRef("agent://scout", tasks)).toBe(1);
		expect(resolveAgentRef("agent://WORK", tasks)).toBe(2);
	});

	test("ambiguous stem throws, naming every candidate", () => {
		const tasks = [
			{ id: 1, agent: "scout-alpha" },
			{ id: 2, agent: "scout-beta" },
			{ id: 3, agent: "worker" },
		];
		expect(() => resolveAgentRef("agent://scout", tasks)).toThrow("pueue:1 (scout-alpha)");
		expect(() => resolveAgentRef("agent://scout", tasks)).toThrow("pueue:2 (scout-beta)");
	});

	test("miss errors with candidates, never silently picks", () => {
		const tasks = [
			{ id: 1, agent: "scout" },
			{ id: 2, agent: "worker" },
		];
		expect(() => resolveAgentRef("agent://planner", tasks)).toThrow("pueue:1 (scout)");
		expect(() => resolveAgentRef("agent://planner", tasks)).toThrow("pueue:2 (worker)");
		expect(() => resolveAgentRef("agent://pueue:99", tasks)).toThrow("Unknown agent reference");
	});

	test("non-agent references return null so the numeric path owns them", () => {
		const tasks = [{ id: 1, agent: "scout" }];
		expect(resolveAgentRef("pueue:1", tasks)).toBeNull();
		expect(resolveAgentRef("42", tasks)).toBeNull();
		expect(resolveAgentRef(undefined, tasks)).toBeNull();
	});
});

describe("resolveAgentRef edges (review fixes)", () => {
	test("empty body is rejected with candidates, never resolves", () => {
		const tasks = [{ id: 1, agent: "scout" }];
		expect(() => resolveAgentRef("agent://", tasks)).toThrow("Known tasks");
		expect(() => resolveAgentRef("agent://  ", tasks)).toThrow("Known tasks");
	});

	test("stem is a prefix match, not a substring", () => {
		const tasks = [
			{ id: 1, agent: "scout" },
			{ id: 2, agent: "escouter" },
		];
		// "cout" is a substring of both but a prefix of neither: unknown.
		expect(() => resolveAgentRef("agent://cout", tasks)).toThrow("Unknown agent reference");
		expect(resolveAgentRef("agent://sco", tasks)).toBe(1);
	});
});
