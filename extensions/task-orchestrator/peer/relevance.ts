// relevance.ts
//
// How relevant a peer is to me, given what it published about its work.
//
// Seam: pure. This module decides an ORDER, not a set: every live peer
// keeps its row. The overlay may reorder peers so the ones touching my
// work are easy to find, but it must never drop a peer or silently
// demote one below the fold - a peer whose work I cannot see is a peer
// whose collision I cannot avoid.
//
// What counts as relevant:
//
//   RELEVANT   - the peer's intent names a path that resolves inside my
//                working directory. We are working in the same tree, so
//                its edits can collide with mine.
//   UNKNOWN    - the peer published no intent, or an intent with no
//                paths, or there is no working directory to compare
//                against. Unknown is NOT unrelated: a peer that named
//                only a label has told me nothing, and nothing is not
//                evidence that it is elsewhere.
//   UNRELATED  - the peer named paths and none of them resolve inside my
//                working directory.
//
// The order is RELEVANT, then UNKNOWN, then UNRELATED. Unknown sits in
// the middle on purpose: sinking it below known-unrelated would bury the
// peers that have not reported yet, which is the opposite of helpful.
//
// Path identity is the stack's own: `pathKey` from `peer/intent.ts`, so
// macOS and Windows compare case-insensitively, and `resolveToolPath`
// from `peer/tool-path.ts`, so `@app.ts` and `app.ts` are one file and
// not two spellings of one file. Containment is by SEGMENT, never by
// string prefix: `/work/app-2` is not inside `/work/app`.

import { isAbsolute, posix, win32 } from "node:path";
import { pathKey } from "./intent.ts";
import { resolveToolPath } from "./tool-path.ts";

/** How relevant a peer is to my working directory. Lower sorts first. */
export enum Relevance {
	/** The peer names a path inside my working directory. */
	Relevant = 0,
	/** Nothing to compare: no intent, no paths, or no cwd. */
	Unknown = 1,
	/** The peer names paths, and none of them are inside my cwd. */
	Unrelated = 2,
}

/** Split a path into its segments.
 *
 * Windows accepts both separators, and a path published from there may
 * carry either, so both split there. POSIX names one separator only: a
 * backslash is an ordinary character in a file name, and splitting on
 * it would cut `my\\file.ts` into two segments that name nothing, so
 * the peer touching it would read as unrelated. */
function segmentsOf(path: string, platform: NodeJS.Platform): string[] {
	const separator = platform === "win32" ? /[\\/]+/ : /\/+/;
	return path.split(separator).filter((segment) => segment.length > 0);
}

/** True when `child` is `parent` or lives inside it.
 *
 * The comparison is by segment, so `/work/app-2` is not inside
 * `/work/app`. The two sides are compared with the stack's own path
 * identity, so the answer does not depend on how the peer spelled the
 * path. */
export function pathWithin(
	parent: string,
	child: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const parentSegments = segmentsOf(pathKey(parent, platform), platform);
	const childSegments = segmentsOf(pathKey(child, platform), platform);
	if (childSegments.length < parentSegments.length) return false;
	for (let i = 0; i < parentSegments.length; i++) {
		if (parentSegments[i] !== childSegments[i]) return false;
	}
	return true;
}

/** How relevant a peer's intent is to `cwd`.
 *
 * `cwd` is MY working directory. It is resolved here rather than
 * trusted, so the comparison is against a normalized path whatever the
 * caller passed: `resolveToolPath` resolves, collapses and normalizes
 * it, and is idempotent on an already-absolute path.
 *
 * The peer's paths are absolute already - the publisher resolved them
 * against its own cwd, and the wire contract rejects a path that is not
 * absolute - so re-resolving them here is harmless and keeps the two
 * sides under the same rules.
 *
 * An absent `cwd` means there is nothing to compare against, so every
 * peer is UNKNOWN and the order stays as it was. */
export function peerRelevance(
	intent: { paths?: string[] } | undefined,
	cwd: string | undefined,
	platform: NodeJS.Platform = process.platform,
): Relevance {
	if (!cwd) return Relevance.Unknown;
	const paths = intent?.paths ?? [];
	if (paths.length === 0) return Relevance.Unknown;
	const pathsApi = platform === "win32" ? win32 : posix;
	// My working directory, normalized the same way as a tool's path, so
	// the two sides are compared under one set of rules.
	const myCwd = resolveToolPath(cwd, cwd, { platform });
	if (!myCwd) return Relevance.Unknown;
	// A published path is absolute and already resolved by the publisher,
	// so it names one file. A path that is not absolute names no file I
	// could compare against - and resolving it against MY cwd would
	// invent a match: a peer working in another directory that published
	// "app.ts" would look like it was working on my "app.ts".
	let comparable = 0;
	for (const path of paths) {
		if (!pathsApi.isAbsolute(path)) continue;
		comparable++;
		const resolved = resolveToolPath(path, myCwd, { platform });
		if (resolved && pathWithin(myCwd, resolved, platform)) return Relevance.Relevant;
	}
	// No comparable path means I cannot say the peer is elsewhere either.
	if (comparable === 0) return Relevance.Unknown;
	return Relevance.Unrelated;
}

/** Order two peers by relevance, for use as a stable sort comparator.
 *
 * Equal relevance compares EQUAL (0), so a stable sort keeps the
 * caller's original order within a tier. That original order is the
 * `startedAt` order, which is what stops the overlay from reshuffling
 * on every poll. This comparator must never break that tie with a
 * name, a ref or a label: a tie-break would move rows for no reason. */
export function compareRelevance(
	left: Relevance,
	right: Relevance,
): number {
	return left - right;
}
