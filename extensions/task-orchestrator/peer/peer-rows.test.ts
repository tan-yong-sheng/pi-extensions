// peer-rows.test.ts
//
// The overlay rows carry the peer's intent (ADR-0017): the label and the
// paths it published, and nothing else when it published nothing.

import { describe, expect, test } from "bun:test";
import { buildPeerRows } from "./peer-rows.ts";
import type { PublicPeer } from "./protocol.ts";

/** A live peer as the registry hands it over. */
function peer(overrides: Partial<PublicPeer> = {}): PublicPeer {
	return {
		version: 2,
		protocol: 2,
		id: "peer-1",
		instanceId: "inst-1",
		name: "worker",
		cwd: "/tmp/worker",
		pid: 4242,
		startedAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		status: "busy",
		inbound: "accept",
		socketPath: "/tmp/peer.sock",
		ref: "a1b2",
		...overrides,
	};
}

describe("the peer rows", () => {
	test("a peer that published an intent carries it onto the row", () => {
		const [row] = buildPeerRows(
			[peer({ intent: { label: "rewriting the registry", paths: ["/tmp/work/a.ts"], at: 1 } })],
			undefined,
		);
		expect(row.intent).toEqual({ label: "rewriting the registry", paths: ["/tmp/work/a.ts"] });
	});

	test("a peer that published nothing carries no intent", () => {
		const [row] = buildPeerRows([peer()], undefined);
		expect(row.intent).toBeUndefined();
	});

	test("an intent with an empty label is dropped", () => {
		const [row] = buildPeerRows([peer({ intent: { label: "", at: 1 } })], undefined);
		expect(row.intent).toBeUndefined();
	});

	test("a label-only intent carries the label and no paths key", () => {
		const [row] = buildPeerRows([peer({ intent: { label: "rewriting the registry", at: 1 } })], undefined);
		expect(row.intent).toEqual({ label: "rewriting the registry" });
		expect(row.intent && "paths" in row.intent).toBe(false);
	});

	test("an intent whose every path is rejected still carries its label", () => {
		// A path with a control character is dropped, not rewritten; when
		// all of them go the row still names the work.
		const [row] = buildPeerRows([peer({ intent: { label: "work", paths: ["\u001b[31m"], at: 1 } })], undefined);
		expect(row.intent).toEqual({ label: "work" });
	});
});
