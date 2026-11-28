// target-resolver.test.ts
//
// The shared target grammar, tested as pure logic: no sockets, no files,
// no Pueue. The participants are the caller's business; this file only
// pins which target string resolves to which participant, and in which
// order of precedence.
//
// Seam: one module per ticket #218. The tools start calling it in the
// following tickets; these tests are the contract they will rely on.

import { describe, expect, test } from "bun:test";
import {
	resolveTarget,
	targetRef,
	type ParticipantSet,
	type SessionParticipant,
	type SubagentParticipant,
} from "./target-resolver.ts";

function session(overrides: Partial<SessionParticipant> = {}): SessionParticipant {
	return {
		name: "01a22246",
		id: "01a22246-fd9d-7328-af1a-3b4d2e0a8a70",
		instanceId: "8915bd41901a453daf23c68b93f67f1d",
		...overrides,
	};
}

function subagent(overrides: Partial<SubagentParticipant> = {}): SubagentParticipant {
	return { taskId: 42, agentName: "scout", ...overrides };
}

const alice = session();
const bob = session({
	name: "01a221ed",
	id: "01a221ed-1111-2222-3333-444455556666",
	instanceId: "43dd7889aabbccddeeff001122334455",
});
// A session whose instance id starts with another session's short name.
const charlie = session({
	name: "charlie",
	id: "charlie-1111-2222-3333-444455556666",
	instanceId: "01a22246cccccccccccccccccccccccc",
});

function participants(overrides: Partial<ParticipantSet> = {}): ParticipantSet {
	return { sessions: [alice, bob, charlie], subagents: [subagent()], ...overrides };
}

describe("session targets", () => {
	test("an exact session name resolves to that session", () => {
		const resolved = resolveTarget("01a22246", participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.instanceId).toBe(alice.instanceId);
	});

	test("a leading @ is ignored", () => {
		const resolved = resolveTarget("@01a22246", participants());
		expect(resolved.kind).toBe("session");
	});

	test("a full session uuid resolves to that session", () => {
		const resolved = resolveTarget(alice.id, participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.name).toBe(alice.name);
	});

	test("a full instance id resolves to that session", () => {
		const resolved = resolveTarget(alice.instanceId, participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.name).toBe(alice.name);
	});

	test("a name [ref] pair resolves to that session", () => {
		const resolved = resolveTarget(`charlie [${charlie.instanceId.slice(0, 8)}]`, participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.name).toBe("charlie");
	});

	test("an instance id prefix resolves when no session carries it as a name", () => {
		const resolved = resolveTarget(bob.instanceId.slice(0, 8), participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.name).toBe(bob.name);
	});

	test("an exact session name wins over a competing instance id prefix", () => {
		const resolved = resolveTarget("01a22246", participants());
		expect(resolved.kind).toBe("session");
		if (resolved.kind !== "session") return;
		expect(resolved.session.name).toBe(alice.name);
		expect(resolved.session.instanceId).toBe(alice.instanceId);
	});

	test("a name [ref] pair must agree on both parts", () => {
		const resolved = resolveTarget(`charlie [${alice.instanceId.slice(0, 8)}]`, participants());
		expect(resolved.kind).toBe("unknown");
	});

	test("an unknown target reports unknown with a reason", () => {
		const resolved = resolveTarget("nobody-here", participants());
		expect(resolved.kind).toBe("unknown");
		if (resolved.kind !== "unknown") return;
		expect(resolved.reason).toContain("No live peer matches");
		expect(resolved.candidates).toEqual([]);
	});

	test("an empty target is rejected", () => {
		const resolved = resolveTarget("   ", participants());
		expect(resolved.kind).toBe("unknown");
		if (resolved.kind !== "unknown") return;
		expect(resolved.reason).toBe("Target is required");
	});

	test("an ambiguous prefix returns the candidate list", () => {
		const twin = session({
			name: "twin-b",
			id: "twin-b-1111-2222-3333-444455556666",
			instanceId: `${bob.instanceId.slice(0, 8)}aaaaaaaaaaaaaaaaaaaaaaaa`,
		});
		const resolved = resolveTarget(bob.instanceId.slice(0, 8), participants({ sessions: [bob, twin] }));
		expect(resolved.kind).toBe("unknown");
		if (resolved.kind !== "unknown") return;
		expect(resolved.candidates.length).toBe(2);
		expect(resolved.reason).toContain("Ambiguous session");
	});
});

describe("subagent targets", () => {
	test("a bare pueue id resolves to the subagent task", () => {
		const resolved = resolveTarget("42", participants());
		expect(resolved.kind).toBe("subagent");
		if (resolved.kind !== "subagent") return;
		expect(resolved.subagent.taskId).toBe(42);
	});

	test("a pueue: prefixed id resolves to the subagent task", () => {
		const resolved = resolveTarget("pueue:42", participants());
		expect(resolved.kind).toBe("subagent");
	});

	test("an agent name stem resolves when it matches exactly one subagent", () => {
		const resolved = resolveTarget("scout", participants());
		expect(resolved.kind).toBe("subagent");
		if (resolved.kind !== "subagent") return;
		expect(resolved.subagent.agentName).toBe("scout");
	});

	test("a pueue: prefixed agent name stem resolves to the subagent task", () => {
		const resolved = resolveTarget("pueue:scout", participants());
		expect(resolved.kind).toBe("subagent");
		if (resolved.kind !== "subagent") return;
		expect(resolved.subagent.taskId).toBe(42);
	});

	test("an ambiguous agent stem returns the candidate list", () => {
		const other = subagent({ taskId: 43, agentName: "scout-deep" });
		const resolved = resolveTarget("scout", participants({ subagents: [subagent(), other] }));
		expect(resolved.kind).toBe("unknown");
		if (resolved.kind !== "unknown") return;
		expect(resolved.candidates.length).toBe(2);
		expect(resolved.reason).toContain("Ambiguous subagent");
	});

	test("an exact session name wins over a numeric subagent id", () => {
		const numericName = session({ name: "42", id: "42-1111-2222-3333-444455556666" });
		const resolved = resolveTarget("42", participants({ sessions: [numericName] }));
		expect(resolved.kind).toBe("session");
	});

	test("an unknown numeric target stays unknown", () => {
		const resolved = resolveTarget("999", participants());
		expect(resolved.kind).toBe("unknown");
	});
});

describe("helpers", () => {
	test("targetRef is the first eight characters of the instance id", () => {
		expect(targetRef(alice.instanceId)).toBe(alice.instanceId.slice(0, 8));
	});
});
