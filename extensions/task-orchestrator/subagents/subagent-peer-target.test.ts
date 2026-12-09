import { describe, expect, test } from "bun:test";

import {
	deliverPeerControlMessage,
	peerControlRefusal,
	routePeerControlTarget,
	type PeerControlBridge,
	type PeerControlParticipants,
} from "./subagent-peer-target.ts";
import { encode } from "../model/task-label.ts";
import { registerSubagent } from "./subagent.ts";
import type { PueueTask } from "../model/task-state.ts";

const SESSION_A = { name: "alpha", id: "alpha-session-id", instanceId: "a".repeat(32) };
const SESSION_B = { name: "beta", id: "beta-session-id", instanceId: "b".repeat(32) };
const SESSIONS = [SESSION_A, SESSION_B];

function task(id: number, agentName?: string): PueueTask {
	return { id, label: encode({ sessionId: "s1", subagentAgent: agentName }) } as PueueTask;
}

function participants(overrides: Partial<PeerControlParticipants> = {}): PeerControlParticipants {
	return { tasks: [], sessions: SESSIONS, ...overrides };
}

describe("routePeerControlTarget", () => {
	test("a session name routes to the session", () => {
		const route = routePeerControlTarget("alpha", participants());
		expect(route).toEqual({ kind: "session", session: SESSION_A });
	});

	test("a full session uuid routes to the session", () => {
		const route = routePeerControlTarget("beta-session-id", participants());
		expect(route.kind).toBe("session");
	});

	test("a pueue id routes to the subagent", () => {
		const route = routePeerControlTarget("pueue:42", participants({ tasks: [task(42, "scout")] }));
		expect(route).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("a bare task id routes to the subagent", () => {
		const route = routePeerControlTarget("42", participants({ tasks: [task(42, "scout")] }));
		expect(route).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("an agent-name stem routes to the subagent", () => {
		const route = routePeerControlTarget("sco", participants({ tasks: [task(42, "scout")] }));
		expect(route).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("a numeric session prefix yields to a task id with the same digits", () => {
		// The control channel resolves sessions before it reads the task
		// list, so the session pass must not answer an instance-id prefix:
		// the full pass applies task-id-before-prefix.
		const numeric = { name: "numeric", id: "numeric-id", instanceId: "12345678aaaabbbbccccddddeeeeffff" };
		const route = routePeerControlTarget("12345678", participants({ tasks: [task(12345678, "scout")], sessions: [...SESSIONS, numeric] }));
		expect(route).toEqual({ kind: "subagent", taskId: 12345678 });
	});

	test("a numeric session prefix still resolves when no task claims it", () => {
		const numeric = { name: "numeric", id: "numeric-id", instanceId: "12345678aaaabbbbccccddddeeeeffff" };
		const route = routePeerControlTarget("12345678", participants({ sessions: [...SESSIONS, numeric] }));
		expect(route).toEqual({ kind: "session", session: numeric });
	});

	test("an agent-name stem with the task list unavailable is unlisted, not unknown", () => {
		const route = routePeerControlTarget("sco", participants({ tasksUnavailable: true, agentNames: ["scout", "reviewer"] }));
		expect(route.kind).toBe("unlisted");
		if (route.kind === "unlisted") expect(route.reason).toContain("Cannot list this session's subagents");
	});

	test("a stem no known agent name matches stays unknown during an outage", () => {
		const route = routePeerControlTarget("nothing-here", participants({ tasksUnavailable: true, agentNames: ["scout"] }));
		expect(route.kind).toBe("unknown");
	});

	test("a stem stays unknown during an outage when no agent names are known", () => {
		const route = routePeerControlTarget("sco", participants({ tasksUnavailable: true }));
		expect(route.kind).toBe("unknown");
	});

	test("an exact session name beats a task with the same stem", () => {
		const scoutSession = { name: "scout", id: "scout-session-id", instanceId: "d".repeat(32) };
		const route = routePeerControlTarget(
			"scout",
			participants({ tasks: [task(42, "scout")], sessions: [...SESSIONS, scoutSession] }),
		);
		expect(route).toEqual({ kind: "session", session: scoutSession });
	});

	test("an exact session name beats a numeric task id", () => {
		const named = { name: "42", id: "numeric-name-id", instanceId: "c".repeat(32) };
		const route = routePeerControlTarget("42", participants({ tasks: [task(42, "scout")], sessions: [...SESSIONS, named] }));
		expect(route).toEqual({ kind: "session", session: named });
	});

	test("a pueue-prefixed target still means a task when no session matches", () => {
		const route = routePeerControlTarget("pueue:scout", participants({ tasks: [task(42, "scout")] }));
		expect(route).toEqual({ kind: "subagent", taskId: 42 });
	});

	test("a peer named pueue:42 is not matched by the bare reserved target", () => {
		const named = { name: "pueue:42", id: "pueue-42-id", instanceId: "e".repeat(32) };
		const route = routePeerControlTarget("pueue:42", participants({ tasks: [], sessions: [...SESSIONS, named] }));
		expect(route.kind).toBe("unknown");
	});

	test("the qualified name [ref] form still routes a pueue:-named peer", () => {
		const named = { name: "pueue:42", id: "pueue-42-id", instanceId: "e".repeat(32) };
		const route = routePeerControlTarget(`pueue:42 [${"e".repeat(8)}]`, participants({ tasks: [], sessions: [...SESSIONS, named] }));
		expect(route).toEqual({ kind: "session", session: named });
	});

	test("an unknown target returns unknown with a reason", () => {
		const route = routePeerControlTarget("nothing-here", participants());
		expect(route.kind).toBe("unknown");
		if (route.kind === "unknown") {
			expect(route.reason).toContain("No live peer matches");
		}
	});

	test("a task reference that cannot be checked is unlisted, not unknown", () => {
		const route = routePeerControlTarget("pueue:42", participants({ tasksUnavailable: true }));
		expect(route.kind).toBe("unlisted");
	});
});

describe("peerControlRefusal", () => {
	test("an unknown target keeps the resolver's miss reason", () => {
		const route = routePeerControlTarget("nothing-here", participants());
		const text = peerControlRefusal("nothing-here", route);
		// The resolver's reason, not a flattened "unknown target": the control
		// channel and `peer send` must refuse with the same wording.
		expect(text).toContain('No live peer matches "nothing-here"');
		expect(text).toContain("Valid targets");
		expect(text).toContain("pueue:<id>");
		expect(text).toContain("instance-id prefix");
	});

	test("a hex-shaped miss keeps the git-object note instead of dropping it", () => {
		const route = routePeerControlTarget("d08bff32", participants());
		const text = peerControlRefusal("d08bff32", route);
		expect(text).toContain("NOT interpreted as a git object");
		expect(text).toContain("Valid targets");
	});

	test("a run reference keeps the short reason and gains the accepted forms once", () => {
		const route = routePeerControlTarget("pueue:42", participants());
		const text = peerControlRefusal("pueue:42", route);
		expect(text).toContain('No live peer matches "pueue:42"');
		// TARGET_FORMS must not appear twice.
		expect(text.split("Valid targets").length - 1).toBe(1);
	});

	test("an ambiguous target lists the candidates", () => {
		const route = routePeerControlTarget("a", participants({ tasks: [task(1, "alpha-agent"), task(2, "alpha-two")] }));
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

	test("a subagent target is left to the caller's own task path", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "pueue:42",
			op: "steer",
			message: "hi",
			participants: participants({ tasks: [task(42, "scout")] }),
			sessionId: "sender",
			bridge,
		});
		expect(delivery).toEqual({ kind: "subagent", taskId: 42 });
		expect(sent).toHaveLength(0);
	});

	test("an unknown target is refused with the grammar", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "nothing-here",
			op: "steer",
			message: "hi",
			participants: participants(),
			sessionId: "sender",
			bridge,
		});
		expect(delivery.kind).toBe("unknown");
		if (delivery.kind === "unknown") {
			expect(delivery.text).toContain('No live peer matches "nothing-here"');
			expect(delivery.text).toContain("pueue:<id>");
		}
	});

	test("a session target with op=read is refused: sessions have no control inbox", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "alpha",
			op: "read",
			participants: participants(),
			sessionId: "sender",
			bridge,
		});
		expect(delivery.kind).toBe("refused");
		if (delivery.kind === "refused") {
			expect(delivery.text).toContain("no control inbox");
		}
		expect(sent).toHaveLength(0);
	});

	test("a session target with op=steer sends through the bridge", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "alpha",
			op: "steer",
			message: "look at this",
			participants: participants(),
			sessionId: "sender-session",
			bridge,
		});
		expect(delivery.kind).toBe("sent");
		if (delivery.kind === "sent") {
			expect(delivery.text).toContain("Peer message accepted");
			expect(delivery.isError).toBeUndefined();
		}
		expect(sent).toEqual([{ target: SESSION_A.instanceId, message: "look at this", sessionId: "sender-session" }]);
	});

	test("a session target with op=followup sends through the bridge", async () => {
		const delivery = await deliverPeerControlMessage({
			target: "beta-session-id",
			op: "followup",
			message: "later",
			participants: participants(),
			sessionId: "sender-session",
			bridge,
		});
		expect(delivery.kind).toBe("sent");
		expect(sent.at(-1)?.target).toBe(SESSION_B.instanceId);
	});
});

describe("the registered subagent tool", () => {
	type CapturedTool = {
		name: string;
		execute: (
			toolCallId: string,
			params: any,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: any,
		) => Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
	};

	function captureTool(bridge?: PeerControlBridge): CapturedTool {
		const tools: CapturedTool[] = [];
		registerSubagent({ registerTool: (tool: CapturedTool) => tools.push(tool) }, bridge);
		const tool = tools.find((entry) => entry.name === "subagent");
		if (!tool) throw new Error("subagent tool was not registered");
		return tool;
	}

	const ctx = {
		cwd: process.cwd(),
		sessionManager: { getSessionId: () => "sender-session" },
		ui: { notify: () => {} },
	};

	test("a peer session name is steered through the bridge, without touching Pueue", async () => {
		const sent: Array<{ target: string; message: string }> = [];
		const tool = captureTool({
			sessions: () => SESSIONS,
			send: async (target, message) => {
				sent.push({ target, message });
				return { text: "Peer message sent: alpha" };
			},
		});
		const result = await tool.execute("call-1", { id: "alpha", op: "steer", message: "hello peer" }, undefined, undefined, ctx);
		expect(result.isError).toBeUndefined();
		expect(result.content[0]?.text).toContain("Peer message sent");
		expect(sent).toEqual([{ target: SESSION_A.instanceId, message: "hello peer" }]);
	});

	test("op=read against a peer session is refused", async () => {
		const tool = captureTool({
			sessions: () => SESSIONS,
			send: async () => ({ text: "should not happen" }),
		});
		const result = await tool.execute("call-2", { id: "alpha", op: "read" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("no control inbox");
	});

	test("an unknown target is refused with the valid target forms", async () => {
		const tool = captureTool({
			sessions: () => SESSIONS,
			send: async () => ({ text: "should not happen" }),
		});
		const result = await tool.execute("call-3", { id: "nothing-here", op: "steer", message: "hi" }, undefined, undefined, ctx);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("pueue:<id>");
	});
});
