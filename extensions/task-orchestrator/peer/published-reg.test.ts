import { describe, expect, test } from "bun:test";
import { createPublishedReg } from "./published-reg.ts";
import type { Peer } from "./protocol.ts";

function peer(name: string): Peer {
	return {
		version: 2,
		protocol: 1,
		id: "session-1",
		instanceId: "instance-1",
		name,
		cwd: "/tmp",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		status: "idle",
		inbound: "accept",
		socketPath: "/tmp/peer.sock",
		token: "t",
	};
}

/** A reader that answers only for "instance-1" and records what it was asked.
 *
 * A reader that ignores its argument would hide a regression that reads
 * the wrong instance, so the fixture refuses every other id and the
 * test can see which one was requested.
 */
function readerFor(current: () => Peer | null): {
	read: (instanceId: string) => Peer | null;
	asked: string[];
} {
	const asked: string[] = [];
	return {
		asked,
		read(instanceId: string) {
			asked.push(instanceId);
			if (instanceId !== "instance-1") return null;
			return current();
		},
	};
}

describe("the published registration", () => {
	test("records the registration the peers can read", () => {
		const reader = readerFor(() => peer("alpha"));
		const published = createPublishedReg(reader.read);
		expect(published.record("instance-1")).toBe(true);
		expect(published.current?.name).toBe("alpha");
		expect(reader.asked).toEqual(["instance-1"]);
	});

	test("reads the instance it was asked for", () => {
		// A different instance has no registration, so the published copy
		// must stay empty: reading anything else would publish the wrong
		// peer.
		const reader = readerFor(() => peer("alpha"));
		const published = createPublishedReg(reader.read);
		expect(published.record("instance-2")).toBe(false);
		expect(published.current).toBeNull();
		expect(reader.asked).toEqual(["instance-2"]);
	});

	test("reports no change when the same registration reads back", () => {
		const reader = readerFor(() => peer("alpha"));
		const published = createPublishedReg(reader.read);
		published.record("instance-1");
		expect(published.record("instance-1")).toBe(false);
	});

	test("reports a change when the name moves", () => {
		let name = "alpha";
		const reader = readerFor(() => peer(name));
		const published = createPublishedReg(reader.read);
		published.record("instance-1");
		name = "beta";
		expect(published.record("instance-1")).toBe(true);
		expect(published.current?.name).toBe("beta");
	});

	test("reports a change when the registration stops reading back", () => {
		// The reader flips from a registration to nothing: that
		// transition is the one that has to be reported, because the
		// published identity must stop naming a peer that is gone.
		let current: Peer | null = peer("alpha");
		const reader = readerFor(() => current);
		const published = createPublishedReg(reader.read);
		published.record("instance-1");
		current = null;
		expect(published.record("instance-1")).toBe(true);
		expect(published.current).toBeNull();
	});

	test("a reader that never saw a registration reports no change", () => {
		const reader = readerFor(() => null);
		const published = createPublishedReg(reader.read);
		expect(published.record("instance-1")).toBe(false);
		expect(published.current).toBeNull();
	});

	test("a cleared registration is forgotten", () => {
		const reader = readerFor(() => peer("alpha"));
		const published = createPublishedReg(reader.read);
		published.record("instance-1");
		published.clear();
		expect(published.current).toBeNull();
	});
});
