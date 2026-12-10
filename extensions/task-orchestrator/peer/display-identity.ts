// display-identity.ts
//
// Seam: pure. How a peer is named in text, and which ref makes that name
// addressable.
//
// Two problems live here, and they are the same problem: a peer name is
// only useful if the reader can turn it back into a target.
//
// 1. A name may be shared. Two sessions can register the same name (a
//    registration race, or a name the user typed twice), and then a bare
//    name is ambiguous and a bare ref may not separate them.
//
// 2. A ref may not be a target. The short ref is the first 8 characters
//    of the instance id, and the instance id is random, so it is usually
//    fine - but it can collide with another peer's exact name, and a ref
//    made only of digits reads as a subagent task id.
//
// So the ref is not fixed at 8 characters: it is the shortest prefix that
// is still a usable target, and it grows one character at a time until it
// is. A ref that cannot be made safe is reported as absent rather than
// printed as if it worked.
//
// The participant set decides both questions. It includes this session
// and, where relevant, the peer an event is about (a peer that just left
// is no longer live but is still named in the line), so a surface that
// lists only the other peers does not get a different answer than a
// surface that lists everything.

/** A peer as the identity helpers see it. */
export type DisplayPeer = {
	/** The registered name. */
	name: string;
	/** The 32-hex instance id. */
	instanceId: string;
	/** The session id, when known. */
	id?: string;
};

/** The number of instance-id characters a ref starts at. */
export const REF_BASE_LENGTH = 8;

/**
 * The plain short ref of an instance id: its first `REF_BASE_LENGTH`
 * characters.
 *
 * One owner for the rule (ADR-0006). A surface that prints a ref beside a
 * name is showing a human a handle, not handing it a target to type: the
 * target-safe ref in `peerRefFor` may grow past this length or be absent
 * entirely, and the two questions must not be answered by the same
 * function. Every place that printed `instanceId.slice(0, 8)` directly
 * came here instead, so the length cannot drift between surfaces.
 *
 * The id must be the instance id. A session id is a uuidv7, so its first
 * `REF_BASE_LENGTH` characters are timestamp bits that collide for every
 * session started in the same 65-second bucket, and the handle would not
 * be addressable.
 */
export function shortRef(instanceId: string): string {
	return instanceId.slice(0, REF_BASE_LENGTH);
}

/** The reserved `name [hex-ref]` syntax. A name that already looks like
 * one cannot be printed bare: the parser would read the bracketed part
 * as a ref. */
const RESERVED_NAME = /\s+\[[0-9a-f]{6,32}\]$/;

/** A ref made only of digits reads as a subagent task id, so it is not a
 * usable bare target. */
const DIGITS_ONLY = /^[0-9]+$/;

/**
 * Whether a candidate prefix is a usable target for this peer.
 *
 * A prefix is rejected when another peer's instance id starts with it
 * (the prefix would match the wrong peer), when it equals another
 * peer's exact name (the name would win the match), or when it is all
 * digits (it would read as a task id). Both rules are exempt at full
 * length: the full instance id is an exact session identity, and exact
 * identities are matched before names and before task ids, so a full-id
 * ref is a usable target even when it spells another peer's name or is
 * all digits.
 */
function isUsableRef(candidate: string, peer: DisplayPeer, others: readonly DisplayPeer[]): boolean {
	const fullLength = candidate.length === peer.instanceId.length;
	for (const other of others) {
		if (other.instanceId === peer.instanceId) continue;
		if (other.instanceId.startsWith(candidate)) return false;
		if (!fullLength && other.name === candidate) return false;
	}
	if (!fullLength && DIGITS_ONLY.test(candidate)) return false;
	return true;
}

/**
 * The shortest instance-id prefix that is a usable target for this peer.
 *
 * It starts at `REF_BASE_LENGTH` and grows one character at a time.
 * Returns undefined when no prefix is safe even at full length, which
 * means the peer can only be addressed by its qualified `name [ref]`
 * form.
 */
export function peerRefFor(peer: DisplayPeer, others: readonly DisplayPeer[]): string | undefined {
	for (let length = REF_BASE_LENGTH; length <= peer.instanceId.length; length++) {
		const candidate = peer.instanceId.slice(0, length);
		if (isUsableRef(candidate, peer, others)) return candidate;
	}
	return undefined;
}

/**
 * The ref for every peer in a set, keyed by instance id.
 *
 * The set is the participant set: this session, the listed peers, and
 * where relevant the peer an event is about.
 *
 * A peer whose no prefix is safe falls back to its full instance id: the
 * base prefix was rejected for a reason, so printing it would name a ref
 * that is not a usable target.
 */
export function targetSafeRefs(participants: readonly DisplayPeer[]): Map<string, string> {
	const refs = new Map<string, string>();
	for (const peer of participants) {
		refs.set(peer.instanceId, peerRefFor(peer, participants) ?? peer.instanceId);
	}
	return refs;
}

/**
 * Rows for a peer listing, each with its target-safe ref.
 *
 * `self` joins the participant set, so a name this session holds counts
 * as taken. `rowFor` builds the caller's own row type; only the `ref`
 * field is replaced.
 */
export function withSafeRefs<P extends DisplayPeer, T extends { instanceId: string; ref: string }>(
	peers: readonly P[],
	self: DisplayPeer,
	rowFor: (peer: P) => T,
): T[] {
	const refs = targetSafeRefs([...peers, self]);
	return peers.map((peer) => {
		const row = rowFor(peer);
		const ref = refs.get(peer.instanceId);
		return ref === undefined ? row : { ...row, ref };
	});
}

/**
 * How a peer is named in text.
 *
 * A unique name is printed bare, because that is what a reader types. A
 * shared name carries its ref, because a bare shared name cannot be
 * turned back into a target. A name that looks like the reserved
 * `name [ref]` syntax carries its ref too: printed bare, the parser
 * would read its own bracketed part as a ref.
 */
export function formatPeerIdentity(peer: DisplayPeer, participants: readonly DisplayPeer[]): string {
	const others = participants.filter((other) => other.instanceId !== peer.instanceId);
	const shared = others.some((other) => other.name === peer.name);
	if (!shared && !RESERVED_NAME.test(peer.name)) return peer.name;
	const ref = peerRefFor(peer, others);
	// No safe prefix: the full instance id still makes a usable target.
	return `${peer.name} [${ref ?? peer.instanceId}]`;
}

/**
 * `formatPeerIdentity` bounded to `maxChars`, always as a usable target.
 *
 * The full identity is `name` or `name [ref]`. When it fits, it is
 * returned as-is. When it does not, the NAME is dropped and the bare ref
 * is returned: a truncated `name... [ref]` is not a target (the resolver
 * needs the whole registered name), and two long names can truncate to the
 * same text, so the ref is the only form that still resolves.
 */
export function formatPeerIdentityBounded(
	peer: DisplayPeer,
	participants: readonly DisplayPeer[],
	maxChars: number,
): string {
	const others = participants.filter((other) => other.instanceId !== peer.instanceId);
	const shared = others.some((other) => other.name === peer.name);
	const ref = peerRefFor(peer, others) ?? peer.instanceId;
	if (!shared && !RESERVED_NAME.test(peer.name)) {
		return peer.name.length <= maxChars ? peer.name : ref;
	}
	const identity = `${peer.name} [${ref}]`;
	return identity.length <= maxChars ? identity : ref;
}

/**
 * How an ambiguity candidate is named.
 *
 * Always qualified, even when the name is unique: the reader is being
 * shown several candidates and has to pick one, so every candidate must
 * be a complete target. Refs are chosen so the candidates stay
 * distinguishable from each other.
 */
export function formatTargetCandidate(peer: DisplayPeer, participants: readonly DisplayPeer[]): string {
	const others = participants.filter((other) => other.instanceId !== peer.instanceId);
	const ref = peerRefFor(peer, others);
	// A candidate is an instruction, so it is never a bare name: the full
	// instance id is the fallback when no prefix is a safe target.
	return `${peer.name} [${ref ?? peer.instanceId}]`;
}
