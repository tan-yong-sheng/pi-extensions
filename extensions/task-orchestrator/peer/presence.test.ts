// presence.test.ts
//
// The presence module turns a peer list into one injected line, and
// turns a changing peer list into one churn line.
//
// The point of these tests: the agent is told about other sessions
// once per session and once per change — never a stream — and a churn
// event is throttled per peer so a flapping peer cannot spam context.

import { describe, expect, test } from "bun:test";
import { createPeerPresence, formatEvents, formatSnapshot, type PresencePeer } from "./presence.ts";

function peer(name: string, cwd = "/home/me/repo"): PresencePeer {
	return { instanceId: name.padEnd(32, "0"), name, cwd };
}

describe("formatSnapshot", () => {
	test("is empty when nobody else is live", () => {
		expect(formatSnapshot([])).toBe("");
	});

	test("names every live peer with its cwd", () => {
		const line = formatSnapshot([peer("alice", "/a"), peer("bob", "/b")]);
		expect(line).toContain("alice (/a)");
		expect(line).toContain("bob (/b)");
		expect(line).toContain('peer action="peers"');
	});

	test("truncates past the inline limit and says how many are left", () => {
		const peers = ["a", "b", "c", "d", "e", "f", "g"].map((n) => peer(n));
		const line = formatSnapshot(peers, 5);
		expect(line).toContain("e");
		expect(line).not.toContain("f (");
		expect(line).toContain("+2 more");
	});
});

describe("formatEvents", () => {
	test("is empty without churn", () => {
		expect(formatEvents([], [])).toBe("");
	});

	test("reports joins and leaves", () => {
		const line = formatEvents([peer("carol")], [peer("dave")]);
		expect(line).toContain("joined: carol");
		expect(line).toContain("left: dave");
	});
});

describe("createPeerPresence", () => {
	test("announces the peers once at start", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: { list: () => [peer("alice")], inject: (text) => void said.push(text) },
		});
		presence.start();
		await Promise.resolve();
		expect(said.length).toBe(1);
		expect(said[0]).toContain("alice");
		presence.stop();
	});

	test("says nothing at start when no other session is live", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: { list: () => [], inject: (text) => void said.push(text) },
		});
		presence.start();
		await Promise.resolve();
		expect(said.length).toBe(0);
		presence.stop();
	});

	test("reports a join once and throttles a repeat", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			throttleMs: 60_000,
			now: () => clock,
		});
		presence.start();
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.filter((line) => line.includes("joined"))).toHaveLength(1);

		// Same peer rejoins inside the throttle window: no second line.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 20));
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.filter((line) => line.includes("joined"))).toHaveLength(1);
		presence.stop();
	});

	test("reports a leave", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
		});
		presence.start();
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		presence.stop();
	});

	test("a broken listing never breaks the session", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: {
				list: () => {
					throw new Error("registry unreadable");
				},
				inject: (text) => void said.push(text),
			},
		});
		presence.start();
		await Promise.resolve();
		expect(said.length).toBe(0);
		expect(presence.snapshot()).toBe("");
		presence.stop();
	});

	test("refresh repeats the current line", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: { list: () => [peer("alice")], inject: (text) => void said.push(text) },
		});
		presence.start();
		await Promise.resolve();
		presence.refresh();
		await Promise.resolve();
		expect(said.length).toBe(2);
		expect(said[1]).toBe(said[0]);
		presence.stop();
	});
});
