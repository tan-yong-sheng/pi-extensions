// display-identity.test.ts
//
// How a peer is named in text, and which ref makes that name addressable.
//
// Seam B of the spec (peer identity): the helpers are pure, so they are
// tested directly here.

import { describe, expect, test } from "bun:test";

import {
	formatPeerIdentity,
	formatTargetCandidate,
	peerRefFor,
	REF_BASE_LENGTH,
	withSafeRefs,
	type DisplayPeer,
} from "./display-identity.ts";

function peer(name: string, instanceId: string): DisplayPeer {
	return { name, instanceId };
}

const ALICE = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
const BOB = peer("beta", "bbbb2222cccc3333dddd4444eeee5555");
const SELF = peer("self", "99999999eeee8888dddd7777cccc6666");

describe("peerRefFor", () => {
	test("a free peer keeps the 8-character ref", () => {
		expect(peerRefFor(ALICE, [ALICE, BOB])).toBe(ALICE.instanceId.slice(0, REF_BASE_LENGTH));
	});

	test("a ref that is another peer's exact name grows until it is free", () => {
		// A peer whose 8-character prefix equals another peer's name.
		const shadowed = peer("aaaa1111", "aaaa1111cccc2222dddd3333eeee4444");
		const named = peer("aaaa1111", "ffff9999eeee8888dddd7777cccc6666");
		// The name peer is named "aaaa1111"; the other peer's 8-char prefix
		// is also "aaaa1111", so the prefix cannot be the ref.
		const ref = peerRefFor(shadowed, [shadowed, named]);
		expect(ref).not.toBe("aaaa1111");
		expect(ref).toBe(shadowed.instanceId.slice(0, REF_BASE_LENGTH + 1));
	});

	test("a ref that collides with another peer's instance-id prefix grows", () => {
		const a = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("beta", "aaaa1111ffff2222cccc3333dddd4444");
		expect(peerRefFor(a, [a, b])).toBe("aaaa1111b");
		expect(peerRefFor(b, [a, b])).toBe("aaaa1111f");
	});

	test("an all-digit ref grows until it includes a hex letter", () => {
		const digits = peer("digits", "12345678aaaa1111bbbb2222cccc3333");
		expect(peerRefFor(digits, [digits])).toBe("12345678a");
	});

	test("a full instance id is allowed even when it is all digits", () => {
		const digits = peer("digits", "12345678901234567890123456789012");
		expect(peerRefFor(digits, [digits])).toBe("12345678901234567890123456789012");
	});
});

describe("formatPeerIdentity", () => {
	test("a unique name is printed bare", () => {
		expect(formatPeerIdentity(ALICE, [ALICE, BOB])).toBe("alpha");
	});

	test("a shared name carries a ref", () => {
		const a = peer("same", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("same", "bbbb2222cccc3333dddd4444eeee5555");
		expect(formatPeerIdentity(a, [a, b])).toBe(`same [${a.instanceId.slice(0, 8)}]`);
		expect(formatPeerIdentity(b, [a, b])).toBe(`same [${b.instanceId.slice(0, 8)}]`);
	});

	test("the ref separates two peers whose names and short refs collide", () => {
		const a = peer("same", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("same", "aaaa1111cccc2222dddd3333eeee5555");
		const first = formatPeerIdentity(a, [a, b]);
		const second = formatPeerIdentity(b, [a, b]);
		expect(first).not.toBe(second);
		expect(first).toMatch(/^same \[[0-9a-f]+\]$/);
		expect(second).toMatch(/^same \[[0-9a-f]+\]$/);
	});

	test("a name that looks like the reserved syntax is qualified", () => {
		const odd = peer("team [abcdef12]", "aaaa1111bbbb2222cccc3333dddd4444");
		expect(formatPeerIdentity(odd, [odd])).toBe(`team [abcdef12] [${odd.instanceId.slice(0, 8)}]`);
	});

	test("the participant set includes the departing peer, so a shared name stays shared", () => {
		const a = peer("same", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("same", "bbbb2222cccc3333dddd4444eeee5555");
		// A leave event lists the departing peer with the remaining ones.
		expect(formatPeerIdentity(a, [a, b])).toContain("[");
	});
});

describe("formatTargetCandidate", () => {
	test("a unique name is still qualified", () => {
		expect(formatTargetCandidate(ALICE, [ALICE, BOB])).toBe(`alpha [${ALICE.instanceId.slice(0, 8)}]`);
	});

	test("candidates stay distinguishable when their short refs collide", () => {
		const a = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("beta", "aaaa1111cccc2222dddd3333eeee5555");
		const first = formatTargetCandidate(a, [a, b]);
		const second = formatTargetCandidate(b, [a, b]);
		expect(first).not.toBe(second);
	});
});

describe("withSafeRefs", () => {
	test("replaces each row's ref with the target-safe one", () => {
		const a = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("beta", "aaaa1111cccc2222dddd3333eeee5555");
		const rows = withSafeRefs([a, b], SELF, (p) => ({ ...p, ref: p.instanceId.slice(0, 8) }));
		expect(rows[0]!.ref).toBe("aaaa1111b");
		expect(rows[1]!.ref).toBe("aaaa1111c");
	});

	test("this session joins the participant set, so its name counts as taken", () => {
		// SELF is named "99999999", which is ALPHA's 8-character prefix, so
		// the ref must grow past it.
		const a = peer("alpha", "99999999bbbb2222cccc3333dddd4444");
		const self = peer("99999999", "eeee5555ffff6666aaaa7777bbbb8888");
		const rows = withSafeRefs([a], self, (p) => ({ ...p, ref: p.instanceId.slice(0, 8) }));
		expect(rows[0]!.ref).toBe("99999999b");
	});
});
