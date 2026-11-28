// child-peer-ids.test.ts
//
// #222: the mapping both listings share — which live peer is which subagent
// child. Pinned here: only live, published, subagent children appear; a
// child whose identity is missing or whose peer ended is skipped so the
// listings can show it without a peer id rather than not at all.

import { describe, expect, test } from "bun:test";
import { collectChildPeerIds } from "./child-peer-ids.ts";
import { encode } from "../model/task-label.ts";
import type { PueueTask } from "../model/task-state.ts";
import type { RunIdentity, RunIdentityResult } from "./run-identity.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const OTHER_INSTANCE = "fedcba9876543210fedcba9876543210";

function task(id: number, agent?: string): PueueTask {
	return {
		id,
		command: "echo hi",
		...(agent ? { label: encode({ sessionId: "session-a", subagentAgent: agent }) } : {}),
	};
}

function identity(instanceId: string, name: string): RunIdentity {
	return { instanceId, sessionId: `session-of-${name}`, name };
}

function ok(id: RunIdentity): RunIdentityResult {
	return { ok: true, identity: id };
}

const NOT_PUBLISHED: RunIdentityResult = { ok: false, cause: "not-published", reason: "no identity.json" };

describe("collectChildPeerIds", () => {
	test("maps a live published subagent child to its peer identity", () => {
		const children = collectChildPeerIds({
			tasks: [task(7, "scout")],
			inboxDirFor: () => "/inbox/7",
			liveInstanceIds: new Set([INSTANCE]),
			readIdentity: () => ok(identity(INSTANCE, "scout-child")),
		});
		expect(children.size).toBe(1);
		const child = children.get(7);
		expect(child).toEqual({
			taskId: 7,
			agentName: "scout",
			peerName: "scout-child",
			peerRef: INSTANCE.slice(0, 8),
			instanceId: INSTANCE,
		});
	});

	test("skips plain background tasks and tasks without an agent label", () => {
		const children = collectChildPeerIds({
			tasks: [task(1), task(2, "scout")],
			inboxDirFor: () => "/inbox",
			liveInstanceIds: new Set([INSTANCE]),
			readIdentity: () => ok(identity(INSTANCE, "scout-child")),
		});
		expect([...children.keys()]).toEqual([2]);
	});

	test("a child whose identity is not published yet is skipped, not fatal", () => {
		const children = collectChildPeerIds({
			tasks: [task(7, "scout"), task(8, "worker")],
			inboxDirFor: (taskId) => `/inbox/${taskId}`,
			liveInstanceIds: new Set([INSTANCE]),
			readIdentity: (dir) => (dir === "/inbox/7" ? ok(identity(INSTANCE, "scout-child")) : NOT_PUBLISHED),
		});
		expect([...children.keys()]).toEqual([7]);
	});

	test("a child with no control inbox is skipped", () => {
		const children = collectChildPeerIds({
			tasks: [task(7, "scout")],
			inboxDirFor: () => undefined,
			liveInstanceIds: new Set([INSTANCE]),
			readIdentity: () => ok(identity(INSTANCE, "scout-child")),
		});
		expect(children.size).toBe(0);
	});

	test("a child whose peer session ended is not live and is skipped", () => {
		const children = collectChildPeerIds({
			tasks: [task(7, "scout"), task(8, "worker")],
			inboxDirFor: (taskId) => `/inbox/${taskId}`,
			liveInstanceIds: new Set([INSTANCE]), // only 7's peer is live
			readIdentity: (dir) =>
				ok(identity(dir === "/inbox/7" ? INSTANCE : OTHER_INSTANCE, dir === "/inbox/7" ? "live-child" : "dead-child")),
		});
		expect([...children.keys()]).toEqual([7]);
	});

	test("a malformed identity read is skipped like an unpublished one", () => {
		const children = collectChildPeerIds({
			tasks: [task(7, "scout")],
			inboxDirFor: () => "/inbox/7",
			liveInstanceIds: new Set([INSTANCE]),
			readIdentity: () => ({ ok: false, cause: "malformed", reason: "not json" }),
		});
		expect(children.size).toBe(0);
	});
});
