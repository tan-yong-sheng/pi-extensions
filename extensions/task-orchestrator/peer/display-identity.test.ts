// display-identity.test.ts
//
// How a peer is named in text, and which ref makes that name addressable.
//
// Seam B of the spec (peer identity): the helpers are pure, so they are
// tested directly here.

import { describe, expect, test } from "bun:test";

import {
	formatPeerIdentity,
	formatPeerIdentityBounded,
	formatTargetCandidate,
	peerRefFor,
	REF_BASE_LENGTH,
	targetSafeRefs,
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

	test("a full instance id is allowed even when it spells another peer's name", () => {
		// Every shorter prefix is all digits, so only the full id is left;
		// the name check must not reject it, because exact identities are
		// matched before names.
		const a = peer("alpha", "12345678901234567890123456789012");
		const named = peer(a.instanceId, "ffff9999eeee8888dddd7777cccc6666");
		expect(peerRefFor(a, [a, named])).toBe(a.instanceId);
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
		// With only the remaining peer the name is unique and prints bare.
		expect(formatPeerIdentity(a, [a])).toBe("same");
		// A leave event lists the departing peer with the remaining ones,
		// and that membership is what keeps the name qualified.
		expect(formatPeerIdentity(a, [a, b])).toBe(`same [${a.instanceId.slice(0, 8)}]`);
	});
});

describe("formatTargetCandidate", () => {
	test("a unique name is still qualified", () => {
		expect(formatTargetCandidate(ALICE, [ALICE, BOB])).toBe(`alpha [${ALICE.instanceId.slice(0, 8)}]`);
	});

	test("candidates stay distinguishable when their short refs collide", () => {
		// Same name AND same 8-character prefix: only the refs can tell the
		// candidates apart, so this fails if the ref stops growing.
		const a = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("alpha", "aaaa1111cccc2222dddd3333eeee5555");
		const first = formatTargetCandidate(a, [a, b]);
		const second = formatTargetCandidate(b, [a, b]);
		expect(first).not.toBe(second);
		expect(first).toBe("alpha [aaaa1111b]");
		expect(second).toBe("alpha [aaaa1111c]");
	});
});

describe("formatPeerIdentityBounded", () => {
	test("a shared name that fits keeps its qualified identity", () => {
		const a = peer("same", "aaaa1111bbbb2222cccc3333dddd4444");
		const b = peer("same", "bbbb2222cccc3333dddd4444eeee5555");
		expect(formatPeerIdentityBounded(a, [a, b], 64)).toBe(`same [${a.instanceId.slice(0, 8)}]`);
	});

	test("a long shared name falls back to the bare ref, which is a usable target", () => {
		const name = "x".repeat(120);
		const long = peer(name, "aaaa1111bbbb2222cccc3333dddd4444");
		const other = peer(name, "bbbb2222cccc3333dddd4444eeee5555");
		const bounded = formatPeerIdentityBounded(long, [long, other], 64);
		// `name... [ref]` would not resolve (the resolver needs the whole
		// registered name), and two long names can truncate to the same
		// text, so the ref is the only form that still targets the peer.
		expect(bounded).toBe("aaaa1111");
	});

	test("a unique name that fits is printed bare", () => {
		const a = peer("alpha", "aaaa1111bbbb2222cccc3333dddd4444");
		expect(formatPeerIdentityBounded(a, [a], 64)).toBe("alpha");
	});

	test("a unique name that does not fit falls back to the bare ref", () => {
		const long = peer("y".repeat(120), "aaaa1111bbbb2222cccc3333dddd4444");
		expect(formatPeerIdentityBounded(long, [long], 64)).toBe("aaaa1111");
	});
});

describe("targetSafeRefs", () => {
	test("a peer with no safe prefix falls back to its full instance id", () => {
		// Two valid 32-character ids sharing their first 31 characters:
		// every prefix of `a` is a prefix of `b`'s id, and `b` is NAMED
		// with `a`'s full id, so no prefix of `a` is a usable ref.
		const a = peer("alpha", "a".repeat(31) + "0");
		const b = peer(a.instanceId, "a".repeat(31) + "1");
		const refs = targetSafeRefs([a, b]);
		expect(refs.get(a.instanceId)).toBe(a.instanceId);
		expect(refs.get(b.instanceId)).toBe(b.instanceId);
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
