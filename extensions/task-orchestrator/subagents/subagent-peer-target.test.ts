import { describe, expect, test } from "bun:test";

import {
	deliverPeerControlMessage,
	peerControlRefusal,
	routePeerControlTarget,
	type PeerControlBridge,
} from "./subagent-peer-target.ts";
import type { PueueTask } from "../model/task-state.ts";
import { encode } from "../model/task-label.ts";

const SESSION_A = { name: "alpha", id: "alpha-session-id", instanceId: "a".repeat(32) };
const SESSION_B = { name: "beta", id: "beta-session-id", instanceId: "b".repeat(32) };
const SESSIONS = [SESSION_A, SESSION_B];

function task(id: number, agentName?: string): PueueTask {
	return { id, label: encode({ sessionId: "s1", subagentAgent: agentName }) } as PueueTask;
}

describe("routePeerControlTarget", () => {
	test("a session name routes to the session", () => {
		const route = routePeerControlTarget("alpha", [task(42, "scout")], SESSIONS);
		expect(route).toEqual({ kind: "session", session: SESSION_A });
	});

	test("a full session uuid routes to the session", () => {
		const route = routePeerControlTarget("beta-session-id", [], SESSIONS);
		expect(route.kind).toBe("session");
	});

	test("a pueue id routes to the subagent", () => {
		const route = routePeerControlTarget("pueue:42", [task(42, "scout")], SESSIONS);
		expect(route.kind).toBe("subagent");
	});

	test("an agent-name stem routes to the subagent", () => {
		const route = routePeerControlTarget("sco", [task(42, "scout")], SESSIONS);
		expect(route.kind).toBe("subagent");
	});

	test("an exact session name beats a numeric task id", () => {
		const named = { name: "42", id: "numeric-name-id", instanceId: "c".repeat(32) };
		const route = routePeerControlTarget("42", [task(42, "scout")], [...SESSIONS, named]);
		expect(route).toEqual({ kind: "session", session: named });
	});

	test("an unknown target returns unknown with its reason", () => {
		const route = routePeerControlTarget("nothing-here", [task(42, "scout")], SESSIONS);
		expect(route.kind).toBe("unknown");
		if (route.kind === "unknown") {
			expect(route.reason).toContain("No live peer matches");
		}
	});
});

describe("peerControlRefusal", () => {
	test("an unknown target names the valid forms", () => {
		const route = routePeerControlTarget("nothing-here", [], SESSIONS);
		if (route.kind !== "unknown") throw new Error("expected unknown");
		const text = peerControlRefusal("nothing-here", route);
		expect(text).toContain('Unknown target "nothing-here"');
		expect(text).toContain("pueue:<id>");
		expect(text).toContain("instance-id prefix");
	});

	test("an ambiguous target lists the candidates", () => {
		const route = routePeerControlTarget("a", [task(1, "alpha-agent"), task(2, "alpha-two")], []);
		if (route.kind !== "unknown") throw new Error("expected unknown");
		const text = peerControlRefusal("a", route);
		expect(text).toContain("Ambiguous target");
		expect(text).toContain("pueue:1");
		expect(text).toContain("pueue:2");
	});
});

describe("deliverPeerControlMessage", () => {
	const sent: Array<{ target: string; message: string; sessionId: string | undefined }> = [];
	const bridge: PeerControlBridge = {
		sessions: () => SESSIONS,
		send: async (target, message, sessionId) => {
			sent.push({ target, message, sessionId });
			return { text: `Peer message accepted: ${target}`, details: { state: "submitted" } };
		},
	};

	test("no bridge leaves the target to the caller's own error path", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "alpha",
			op: "steer",
			message: "hi",
			tasks: [],
			sessionId: "sender",
			bridge: undefined,
		});
		expect(delivery.handled).toBe(false);
	});

	test("a subagent target is left to the caller's own error path", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "pueue:42",
			op: "steer",
			message: "hi",
			tasks: [task(42, "scout")],
			sessionId: "sender",
			bridge,
		});
		expect(delivery.handled).toBe(false);
		expect(sent).toHaveLength(0);
	});

	test("an unknown target is refused with the grammar", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "nothing-here",
			op: "steer",
			message: "hi",
			tasks: [],
			sessionId: "sender",
			bridge,
		});
		expect(delivery.handled).toBe(true);
		if (delivery.handled) {
			expect(delivery.isError).toBe(true);
			expect(delivery.text).toContain("Unknown target");
			expect(delivery.text).toContain("pueue:<id>");
		}
	});

	test("a session target with op=read is refused: sessions have no control inbox", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "alpha",
			op: "read",
			tasks: [],
			sessionId: "sender",
			bridge,
		});
		expect(delivery.handled).toBe(true);
		if (delivery.handled) {
			expect(delivery.isError).toBe(true);
			expect(delivery.text).toContain("no control inbox");
		}
		expect(sent).toHaveLength(0);
	});

	test("a session target with op=steer sends through the bridge", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "alpha",
			op: "steer",
			message: "look at this",
			tasks: [],
			sessionId: "sender-session",
			bridge,
		});
		expect(delivery.handled).toBe(true);
		if (delivery.handled) {
			expect(delivery.isError).toBe(false);
			expect(delivery.text).toContain("Peer message accepted");
		}
		expect(sent).toEqual([{ target: SESSION_A.instanceId, message: "look at this", sessionId: "sender-session" }]);
	});

	test("a session target with op=followup sends through the bridge", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "beta-session-id",
			op: "followup",
			message: "later",
			tasks: [],
			sessionId: "sender-session",
			bridge,
		});
		expect(delivery.handled).toBe(true);
		expect(sent.at(-1)?.target).toBe(SESSION_B.instanceId);
	});
});
