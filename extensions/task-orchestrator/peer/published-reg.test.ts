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

describe("the published registration", () => {
	test("records the registration the peers can read", () => {
		const published = createPublishedReg(() => peer("alpha"));
		expect(published.record("instance-1")).toBe(true);
		expect(published.current?.name).toBe("alpha");
	});

	test("reports no change when the same registration reads back", () => {
		const published = createPublishedReg(() => peer("alpha"));
		published.record("instance-1");
		expect(published.record("instance-1")).toBe(false);
	});

	test("reports a change when the name moves", () => {
		let name = "alpha";
		const published = createPublishedReg(() => peer(name));
		published.record("instance-1");
		name = "beta";
		expect(published.record("instance-1")).toBe(true);
		expect(published.current?.name).toBe("beta");
	});

	test("reports a change when the registration stops reading back", () => {
		const published = createPublishedReg(() => peer("alpha"));
		published.record("instance-1");
		const gone = createPublishedReg(() => null);
		expect(gone.record("instance-1")).toBe(false);
	});

	test("a cleared registration is remembered as nothing", () => {
		const published = createPublishedReg(() => peer("alpha"));
		published.record("instance-1");
		published.clear();
		expect(published.current).toBeNull();
	});
});
