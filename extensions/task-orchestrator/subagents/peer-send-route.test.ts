// peer-send-route.test.ts — #220: where a `peer send` target goes.

import { describe, expect, test } from "bun:test";
import { routePeerSendTarget, type SendParticipantSet } from "./peer-send-route.ts";
const sessions = [
	{ name: "01a22246", id: "01a22246-fd9d-7328-af1a-3b4d2e0a8a70", instanceId: "a".repeat(32) },
	{ name: "01a221ed", id: "01a221ed-0000-0000-0000-000000000000", instanceId: "b".repeat(32) },
];

const subagents = [
	{ taskId: 42, agentName: "scout" },
	{ taskId: 43, agentName: "reviewer" },
];

const participants = (over: Partial<SendParticipantSet> = {}): SendParticipantSet => ({
	sessions,
	subagents,
	...over,
});

describe("routePeerSendTarget", () => {
	test("an exact session name stays on the peer path", () => {
		expect(routePeerSendTarget("01a22246", participants())).toEqual({ kind: "peer" });
	});

	test("a full session uuid stays on the peer path", () => {
		expect(routePeerSendTarget("01a22246-fd9d-7328-af1a-3b4d2e0a8a70", participants())).toEqual({ kind: "peer" });
	});

	test("a bare pueue id routes to that subagent", () => {
		expect(routePeerSendTarget("42", participants())).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("a pueue:-prefixed id routes to that subagent", () => {
		expect(routePeerSendTarget("pueue:43", participants())).toEqual({ kind: "subagent", taskId: 43 });
	});

	test("an agent-name stem routes when exactly one subagent matches", () => {
		expect(routePeerSendTarget("scout", participants())).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("an exact session name wins over a numeric subagent id", () => {
		const named = [{ name: "42", id: "42-0000-0000-0000-000000000000", instanceId: "c".repeat(32) }];
		expect(routePeerSendTarget("42", participants({ sessions: named }))).toEqual({ kind: "peer" });
	});

	test("a pueue id that is not this session's subagent is refused with the target forms", () => {
		const route = routePeerSendTarget("99", participants());
		expect(route.kind).toBe("refused");
		if (route.kind === "refused") {
			expect(route.reason).toContain("No live peer matches");
			expect(route.reason).toContain("Valid targets");
			expect(route.reason).toContain("pueue:<id>");
			expect(route.reason).toContain("instance-id prefix");
		}
	});

	test("a pueue id with no subagents at all is refused the same way", () => {
		const route = routePeerSendTarget("pueue:7", participants({ subagents: [] }));
		expect(route.kind).toBe("refused");
	});

	test("an unknown session-style target keeps the peer path's own error", () => {
		expect(routePeerSendTarget("not-a-peer", participants())).toEqual({ kind: "peer" });
	});

	test("an ambiguous agent-name stem is refused with its candidates", () => {
		const route = routePeerSendTarget("pueue:rev", participants({
			subagents: [
				{ taskId: 43, agentName: "reviewer" },
				{ taskId: 44, agentName: "reviewer-2" },
			],
		}));
		expect(route.kind).toBe("refused");
		if (route.kind === "refused") expect(route.reason).toContain("Ambiguous");
	});

	test("an unavailable subagent list refuses a pueue-style target", () => {
		const route = routePeerSendTarget("42", participants({ subagents: [], subagentsUnavailable: true }));
		expect(route.kind).toBe("refused");
		if (route.kind === "refused") {
			expect(route.reason).toContain("Cannot list this session's subagents");
		}
	});

	test("an unavailable subagent list does not block a session target", () => {
		expect(routePeerSendTarget("01a22246", participants({ subagents: [], subagentsUnavailable: true }))).toEqual({ kind: "peer" });
	});

	test("an unavailable subagent list does not block an unknown session-style target", () => {
		expect(routePeerSendTarget("not-a-peer", participants({ subagents: [], subagentsUnavailable: true }))).toEqual({ kind: "peer" });
	});

	test("an unavailable subagent list refuses an agent-name stem", () => {
		const route = routePeerSendTarget("sco", participants({ subagents: [], subagentsUnavailable: true, agentNames: ["scout"] }));
		expect(route.kind).toBe("refused");
		if (route.kind === "refused") expect(route.reason).toContain("Cannot list this session's subagents");
	});

	test("an agent-name stem with the list available keeps the peer path when nothing matches", () => {
		expect(routePeerSendTarget("sco", participants({ subagents: [], agentNames: ["scout"] }))).toEqual({ kind: "peer" });
	});

	test("a peer named pueue:42 is not matched by the bare reserved target", () => {
		const named = [{ name: "pueue:42", id: "pueue-42-0000-0000-0000-000000000000", instanceId: "d".repeat(32) }];
		const route = routePeerSendTarget("pueue:42", participants({ sessions: named, subagents: [] }));
		// Reserved for a run: with no matching subagent it is refused, not
		// delivered to the peer that happens to carry the name.
		expect(route.kind).toBe("refused");
	});

	test("the qualified name [ref] form still routes a pueue:-named peer to the peer path", () => {
		const named = [{ name: "pueue:42", id: "pueue-42-0000-0000-0000-000000000000", instanceId: "d".repeat(32) }];
		const route = routePeerSendTarget(`pueue:42 [${"d".repeat(8)}]`, participants({ sessions: named, subagents: [] }));
		expect(route).toEqual({ kind: "peer" });
	});
});
