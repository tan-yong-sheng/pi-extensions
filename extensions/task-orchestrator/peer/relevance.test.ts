// relevance.test.ts
//
// The relevance order for the peer overlay.
//
// Three things are load-bearing here and each has its own test:
//
//   - a peer is NEVER dropped, whatever its relevance;
//   - "unknown" is not "unrelated", and sorts between the two;
//   - the sort is stable, so equal relevance keeps the `startedAt` order.

import { describe, expect, test } from "bun:test";
import { pathWithin, peerRelevance, Relevance } from "./relevance.ts";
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

/** The refs of the rows, in order - the thing the overlay shows. */
function refs(rows: { ref: string }[]): string[] {
	return rows.map((row) => row.ref);
}

describe("relevance", () => {
	test("a peer whose intent names a path inside my cwd is relevant", () => {
		expect(peerRelevance({ paths: ["/work/app.ts"] }, "/work")).toBe(Relevance.Relevant);
	});

	test("a peer whose intent names a path outside my cwd is unrelated", () => {
		expect(peerRelevance({ paths: ["/elsewhere/app.ts"] }, "/work")).toBe(Relevance.Unrelated);
	});

	test("a peer that published no intent is unknown, not unrelated", () => {
		expect(peerRelevance(undefined, "/work")).toBe(Relevance.Unknown);
	});

	test("a peer that named only a label is unknown, not unrelated", () => {
		expect(peerRelevance({}, "/work")).toBe(Relevance.Unknown);
	});

	test("without a cwd there is nothing to compare, so every peer is unknown", () => {
		expect(peerRelevance({ paths: ["/work/app.ts"] }, undefined)).toBe(Relevance.Unknown);
	});

	test("a peer that named some paths and one of them is mine is relevant", () => {
		expect(peerRelevance({ paths: ["/elsewhere/a.ts", "/work/b.ts"] }, "/work")).toBe(Relevance.Relevant);
	});

	test("a peer on one of my files is direct, and outranks a peer in my directory", () => {
		// Same file is the strongest collision signal there is, so it must
		// beat a peer that is merely in the same tree.
		expect(peerRelevance({ paths: ["/work/a.ts"] }, "/work", undefined, ["/work/a.ts"])).toBe(Relevance.Direct);
		expect(peerRelevance({ paths: ["/work/b.ts"] }, "/work", undefined, ["/work/a.ts"])).toBe(Relevance.Relevant);
	});

	test("direct compares resolved paths on both sides, not just the peer's", () => {
		// The two sides were normalized differently - the peer's path through
		// the resolver, mine only keyed - so on Windows, where a POSIX spelling
		// resolves to a different file, a peer on my own file fell back to
		// merely relevant. Both sides go through the resolver now.
		expect(peerRelevance({ paths: ["/work/a.ts"] }, "/work", "win32", ["/work/a.ts"])).toBe(Relevance.Direct);
		expect(
			peerRelevance({ paths: [String.raw`C:\work\a.ts`] }, String.raw`C:\work`, "win32", [
				String.raw`C:\work\a.ts`,
			]),
		).toBe(Relevance.Direct);
	});

	test("direct survives a different spelling and a case-insensitive platform", () => {
		// The two sides are compared with the stack's own path identity, so
		// a peer that spelled the same file another way still matches.
		expect(peerRelevance({ paths: ["/work/./a.ts"] }, "/work", undefined, ["/work/a.ts"])).toBe(Relevance.Direct);
		expect(peerRelevance({ paths: ["/WORK/A.ts"] }, "/work", "darwin", ["/work/a.ts"])).toBe(Relevance.Direct);
	});

	test("direct wins when the peer names a merely nearby path first", () => {
		// The loop must not stop at the first path inside my cwd: the peer's
		// second path is one of mine, so it is direct, not merely relevant.
		expect(peerRelevance({ paths: ["/work/b.ts", "/work/a.ts"] }, "/work", undefined, ["/work/a.ts"])).toBe(
			Relevance.Direct,
		);
	});

	test("without my own paths every peer falls back to the directory comparison", () => {
		// A session that has not touched a file publishes no paths, so the
		// order is coarser but never wrong.
		expect(peerRelevance({ paths: ["/work/a.ts"] }, "/work", undefined, [])).toBe(Relevance.Relevant);
	});

	test("a path inside a sibling directory is not inside my cwd", () => {
		// `/work/app-2` shares a string prefix with `/work/app`, but it is
		// a different directory. A string-prefix containment check would
		// call this relevant.
		expect(peerRelevance({ paths: ["/work/app-2/a.ts"] }, "/work/app")).toBe(Relevance.Unrelated);
	});

	test("a cwd that is not normalized is normalized before the comparison", () => {
		// The caller passes `process.cwd()`, which is absolute, but the
		// comparator does not trust that: a trailing slash, a "." segment
		// and a doubled separator all name the same directory, and a
		// peer working inside it is relevant either way.
		expect(peerRelevance({ paths: ["/work/app.ts"] }, "/work/")).toBe(Relevance.Relevant);
		expect(peerRelevance({ paths: ["/work/app.ts"] }, "/work/./")).toBe(Relevance.Relevant);
		expect(peerRelevance({ paths: ["/work/app.ts"] }, "//work")).toBe(Relevance.Relevant);
	});

	test("a relative path names no file, so it is unknown rather than relevant", () => {
		// A published path is always absolute, so this state cannot reach
		// the comparator in production. But if it ever did, resolving it
		// against MY cwd would invent a match: a peer working in another
		// directory that published "app.ts" would look like it was working
		// on my "app.ts".
		expect(peerRelevance({ paths: ["app.ts"] }, "/work")).toBe(Relevance.Unknown);
		expect(peerRelevance({ paths: ["app.ts"] }, "/work", "win32")).toBe(Relevance.Unknown);
	});

	test("a relative path beside an absolute one does not decide the tier", () => {
		// The absolute path decides: it is outside my cwd, so the peer is
		// unrelated. The relative one must not turn it into a match.
		expect(peerRelevance({ paths: ["app.ts", "/other/a.ts"] }, "/work")).toBe(Relevance.Unrelated);
	});

	test("containment is by segment, not by string prefix", () => {
		expect(pathWithin("/work/app", "/work/app/a.ts")).toBe(true);
		expect(pathWithin("/work/app", "/work/app")).toBe(true);
		expect(pathWithin("/work/app", "/work/app-2/a.ts")).toBe(false);
		expect(pathWithin("/work/app", "/work")).toBe(false);
	});

	test("containment compares case-insensitively where the platform does", () => {
		expect(pathWithin("/work/app", "/WORK/APP/a.ts", "win32")).toBe(true);
		expect(pathWithin("/work/app", "/WORK/APP/a.ts", "darwin")).toBe(true);
		expect(pathWithin("/work/app", "/WORK/APP/a.ts", "linux")).toBe(false);
	});

	test("a backslash is a separator on Windows and a file-name character on POSIX", () => {
		// On POSIX a backslash is an ordinary character, so this path names
		// one file directly inside /work. Splitting on it would cut that
		// name in two and read the peer as unrelated.
		expect(pathWithin("/work", "/work/my\\file.ts", "linux")).toBe(true);
		// On Windows the same string is a directory and a file inside it.
		expect(pathWithin("C:\\work", "C:\\work\\dir\\a.ts", "win32")).toBe(true);
		expect(pathWithin("C:\\work", "C:\\other\\a.ts", "win32")).toBe(false);
	});
});

describe("the peer rows in relevance order", () => {
	test("a peer on my file outranks a peer in my directory", () => {
		// Both are inside /work, so the directory comparison alone cannot
		// separate them. Only the same-file band puts the peer I would
		// actually collide with first - and it has the LATER ref, so a sort
		// that ignored the band would leave it second.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-near", startedAt: 3, intent: { label: "nearby", paths: ["/work/b.ts"], at: 1 } }),
				peer({ ref: "z-same", startedAt: 2, intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
			],
			undefined,
			"/work",
			["/work/a.ts"],
		);
		expect(refs(rows)).toEqual(["z-same", "a-near"]);
	});

	test("a relevant peer comes first", () => {
		// The relevant peer has the LATER ref, so a sort that did not put
		// relevance first would leave it second.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-unr", startedAt: 3, intent: { label: "elsewhere", paths: ["/other/a.ts"], at: 1 } }),
				peer({ ref: "z-rel", startedAt: 2, intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
			],
			undefined,
			"/work",
		);
		expect(refs(rows)).toEqual(["z-rel", "a-unr"]);
	});

	test("a relevant peer outranks an unknown one", () => {
		// The UNKNOWN peer has the EARLIER ref, so a tier order that put
		// unknown on a par with relevant - or above it - would keep the
		// unknown peer first.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-unk" }),
				peer({ ref: "z-rel", intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
			],
			undefined,
			"/work",
		);
		expect(refs(rows)).toEqual(["z-rel", "a-unk"]);
	});

	test("every peer keeps its row, whatever its relevance", () => {
		const rows = buildPeerRows(
			[
				peer({ ref: "rel", intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
				peer({ ref: "unk" }),
				peer({ ref: "unr", intent: { label: "theirs", paths: ["/other/a.ts"], at: 1 } }),
			],
			undefined,
			"/work",
		);
		expect(refs(rows).sort()).toEqual(["rel", "unk", "unr"]);
		expect(rows).toHaveLength(3);
	});

	test("unknown sorts between relevant and unrelated", () => {
		// The refs are chosen so the UNKNOWN peer's ref sorts LAST and the
		// UNRELATED peer's ref sorts FIRST. A test where the accidental
		// order happens to match the right one cannot tell a wrong tier
		// order from the right one.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-unr", intent: { label: "theirs", paths: ["/other/a.ts"], at: 1 } }),
				peer({ ref: "z-unk" }),
				peer({ ref: "m-rel", intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
			],
			undefined,
			"/work",
		);
		expect(refs(rows)).toEqual(["m-rel", "z-unk", "a-unr"]);
	});

	test("peers of equal relevance keep the startedAt order", () => {
		// Two unrelated peers. The NEWER session has the LATER ref, so a
		// sort that broke the tie on the ref instead of keeping the
		// `startedAt` order would put `older` first.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-older", startedAt: 1, intent: { label: "theirs", paths: ["/other/a.ts"], at: 1 } }),
				peer({ ref: "z-newer", startedAt: 2, intent: { label: "theirs", paths: ["/other/b.ts"], at: 1 } }),
			],
			undefined,
			"/work",
		);
		expect(refs(rows)).toEqual(["z-newer", "a-older"]);
	});

	test("without a cwd the order is the startedAt order", () => {
		// The peer whose intent IS mine has the EARLIER ref and the EARLIER
		// session, so a sort that ran without a cwd - and so reordered by
		// relevance - would put it first. Without a cwd there is nothing
		// to compare, so the order is the `startedAt` order.
		const rows = buildPeerRows(
			[
				peer({ ref: "a-older", startedAt: 1, intent: { label: "mine", paths: ["/work/a.ts"], at: 1 } }),
				peer({ ref: "z-newer", startedAt: 2 }),
			],
			undefined,
		);
		expect(refs(rows)).toEqual(["z-newer", "a-older"]);
	});
});
