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

let nextInstance = 0;

function peer(name: string, cwd = "/home/me/repo"): PresencePeer {
	nextInstance += 1;
	// A distinct instance id per peer, so no two names are ever shared and
	// the bare-name form is what these tests see.
	const instanceId = nextInstance.toString(16).padStart(8, "0") + "0".repeat(24);
	return { id: name.padEnd(32, "0"), name, instanceId, cwd };
}

/** Past every grace window used below, so a held change may be reported. */
const PAST_GRACE = 90_000;

describe("formatSnapshot", () => {
	test("says so when nobody else is live", () => {
		expect(formatSnapshot([])).toBe("No other Pi sessions are live here.");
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
		expect(line).toContain("e (/home/me/repo)");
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

	test("counts the peers it leaves out", () => {
		const joined = ["a", "b", "c", "d", "e", "f", "g"].map((n) => peer(n));
		const line = formatEvents(joined, [], 5);
		expect(line).toContain("+2 more");
		expect(line).not.toContain("f (");
	});

	test("stays within its character budget", () => {
		const long = Array.from({ length: 40 }, (_, i) => peer(`p${i}`, `/very/long/path/${"x".repeat(60)}`));
		const line = formatEvents(long, [], 40);
		expect(line.length).toBeLessThanOrEqual(600);
		expect(line).toContain("truncated");
	});

	test("qualifies a join or leave whose name is shared with a peer that stayed live", () => {
		const staying: PresencePeer = { id: "stay", name: "alice", instanceId: "aaaa1111bbbb2222cccc3333dddd4444", cwd: "/a" };
		const joined: PresencePeer = { id: "join", name: "alice", instanceId: "aaaa1111ffff2222cccc3333dddd4444", cwd: "/b" };
		const left: PresencePeer = { id: "left", name: "alice", instanceId: "bbbb2222cccc3333dddd4444eeee5555", cwd: "/c" };
		const line = formatEvents([joined], [left], 5, null, [staying, joined]);
		// Both lines carry a ref: the staying peer is not in either list, but
		// its name is still taken.
		expect(line).toContain("joined: alice [aaaa1111f]");
		expect(line).toContain("left: alice [bbbb2222]");
	});

	test("falls back to the instance id, not the session id, when a peer has no name", () => {
		// The session id is a uuidv7: its first 8 characters are timestamp
		// bits, so every session started in the same 65-second bucket shares
		// them. A ref built from it would collide and would not be
		// addressable, so the fallback must be the instance id.
		const unnamed: PresencePeer = {
			id: "0198f0c1-2b3c-7d4e-8f90-a1b2c3d4e5f6",
			name: "",
			instanceId: "c0ffee11deadbeef0000000012345678",
			cwd: "/a",
		};
		const line = formatEvents([unnamed], [], 5);
		expect(line).toContain("c0ffee11");
		expect(line).not.toContain("0198f0c1");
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

	test("announces again when the session restarts", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: { list: () => [peer("alice")], inject: (text) => void said.push(text) },
		});
		// A reload, resume, or fork lands here: the file it re-reads may hold
		// a stale line or none at all, so the current set is stated again.
		presence.start();
		await Promise.resolve();
		presence.start();
		await Promise.resolve();
		expect(said).toHaveLength(2);
		expect(said[1]).toBe(said[0]);
		presence.stop();
	});

	test("a reloaded peer keeps its identity and is not a leave and a join", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
		});
		presence.start();
		// A reload: the registration is gone for a poll, then the same
		// session id is back. Nothing to report.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 20));
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.filter((line) => line.includes("joined") || line.includes("left"))).toHaveLength(0);
		presence.stop();
	});

	test("says at start that nobody else is live", async () => {
		const said: string[] = [];
		const presence = createPeerPresence({
			host: { list: () => [], inject: (text) => void said.push(text) },
		});
		presence.start();
		await Promise.resolve();
		expect(said).toEqual(["No other Pi sessions are live here."]);
		presence.stop();
	});

	test("reports a join once and throttles a repeat", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 0,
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

	test("reports a leave once the grace window has passed", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			now: () => clock,
		});
		presence.start();
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		// Still inside the grace window: a peer that comes back cancels this.
		expect(said.some((line) => line.includes("left: alice"))).toBe(false);
		clock += PAST_GRACE;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		presence.stop();
	});

	test("a departure inside the throttle window is still reported later", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 0,
			throttleMs: 60_000,
			now: () => clock,
		});
		presence.start();
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(true);
		// Alice leaves right after joining: the leave waits for the window.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(false);
		clock += PAST_GRACE + 60_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		presence.stop();
	});

	test("a peer that leaves and comes back inside the window settles to no join", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			throttleMs: 60_000,
			now: () => clock,
		});
		presence.start();
		// Alice leaves: the departure is held until the grace window passes.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(false);
		clock += PAST_GRACE;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		// She comes back inside the window: the join waits.
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(false);
		// She leaves again before the window ends: the net change is nothing.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += PAST_GRACE;
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += 120_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(false);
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

describe("a peer that comes back", () => {
	test("a reload gap does not announce a departure", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 200,
			now: () => clock,
		});
		presence.start();
		// The registration is gone for one poll, then the same session is back.
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 30));
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(said.filter((line) => line.includes("joined") || line.includes("left"))).toHaveLength(0);
		presence.stop();
	});

	test("a peer that stays gone is reported after the grace window", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 200,
			now: () => clock,
		});
		presence.start();
		peers = [];
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += PAST_GRACE;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		presence.stop();
	});
});

describe("the settle window", () => {
	test("a join is reported only after the change has persisted", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 5_000,
			now: () => clock,
		});
		presence.start();
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(false);
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(true);
		presence.stop();
	});

	test("an exit and a fast rejoin announce nothing", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 5_000,
			throttleMs: 5_000,
			now: () => clock,
		});
		presence.start();
		peers = [];
		clock += 2_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		peers = [peer("alice")];
		clock += 2_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.filter((line) => line.includes("joined:") || line.includes("left:"))).toHaveLength(0);
		presence.stop();
	});

	test("a join and a fast exit announce nothing", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 5_000,
			now: () => clock,
		});
		presence.start();
		peers = [peer("alice")];
		clock += 2_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		peers = [];
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.filter((line) => line.includes("joined:") || line.includes("left:"))).toHaveLength(0);
		presence.stop();
	});

	test("a peer that rejoins after a refresh is announced again", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 5_000,
			throttleMs: 5_000,
			now: () => clock,
		});
		presence.start();
		peers = [];
		presence.refresh();
		await new Promise((resolve) => setTimeout(resolve, 40));
		peers = [peer("alice")];
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(true);
		presence.stop();
	});

	test("a rejoin after a reported departure is announced again", async () => {
		const said: string[] = [];
		let peers: PresencePeer[] = [peer("alice")];
		let clock = 1_000;
		const presence = createPeerPresence({
			host: { list: () => peers, inject: (text) => void said.push(text) },
			pollIntervalMs: 5,
			graceMs: 5_000,
			throttleMs: 5_000,
			now: () => clock,
		});
		presence.start();
		peers = [];
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("left: alice"))).toBe(true);
		peers = [peer("alice")];
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		clock += 6_000;
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(said.some((line) => line.includes("joined: alice"))).toBe(true);
		presence.stop();
	});
});
