// fallback-name.ts
//
// Seam: pure. The name a session registers under when the user named none.
//
// A Pi session id is uuidv7: 48 bits of millisecond timestamp, then
// version, then random. Its first 8 hex characters are the top 32
// timestamp bits, so every session started inside the same aligned
// 65.536-second window shares those 8 characters. The bare prefix is
// therefore not a name but a bucket: two working copies opened in one
// window register the same name, and neither can be addressed by it.
//
// The discriminator comes from the instance id instead, which is random
// rather than time-ordered. It is a growing prefix of that id, so two
// sessions in one bucket derive different names, and the name still reads
// as "the session id prefix, plus which one of us" - a plain token the
// target grammar already accepts.
//
// The check is best-effort under concurrent registration: two sessions
// that register at the same instant can still land on one name, and the
// disambiguated rendering of peer names is what keeps such a pair
// distinguishable.

import { cleanName } from "./protocol.ts";

/** Characters of the session id kept as the base of a fallback name. */
export const FALLBACK_BASE_LENGTH = 8;

/**
 * Characters of the instance id kept in the first discriminator.
 *
 * Four hex characters are 16 bits: enough to separate most peers in one
 * bucket, and short enough that the name stays readable. When they are
 * not enough the prefix grows by one character at a time.
 */
export const FALLBACK_DISCRIMINATOR_LENGTH = 4;

/** The base of a fallback name: the first characters of the session id. */
export function fallbackNameBase(sessionId: string): string {
	return sessionId.slice(0, FALLBACK_BASE_LENGTH);
}

/**
 * The name a session registers under, given the names already in use.
 *
 * `isTaken` answers whether a candidate name is held by a live peer other
 * than this session. The base name wins when it is free. Otherwise the
 * discriminator grows one character at a time, and the first candidate no
 * live peer holds wins. When every length is taken the full-length
 * suffix is kept: the name is then shared, which the shared-name
 * rendering handles.
 */
export function deriveFallbackName(options: {
	/** The session id prefix the name starts from. */
	base: string;
	/** This session's instance id; the discriminator is a prefix of it. */
	instanceId: string;
	/** True when a live peer other than this session holds the name. */
	isTaken: (name: string) => boolean;
}): string {
	// The published name is the cleaned one, so the base is cleaned here
	// too: the collision check and the name peers read off the disk have
	// to be the same string, or two peers can publish the same name.
	const base = cleanName(options.base);
	if (!options.isTaken(base)) return base;
	for (let length = FALLBACK_DISCRIMINATOR_LENGTH; length < options.instanceId.length; length++) {
		const candidate = withDiscriminator(base, options.instanceId.slice(0, length));
		if (!options.isTaken(candidate)) return candidate;
	}
	// Every shorter length was taken. Keep the full suffix and accept the
	// shared name rather than refusing to register.
	return withDiscriminator(base, options.instanceId);
}

/** The base and its discriminator, in a name that survives the cleaning
 * the published name goes through.
 *
 * The cleaning truncates the name, so a base already at the limit would
 * lose the discriminator and collide with the very peer it was
 * disambiguated from. The base gives up the room the discriminator
 * needs. */
function withDiscriminator(base: string, discriminator: string): string {
	const candidate = `${base}-${discriminator}`;
	const published = cleanName(candidate);
	if (published === candidate) return candidate;
	const room = Array.from(base).length - (Array.from(candidate).length - Array.from(published).length);
	return `${Array.from(base).slice(0, room).join("")}-${discriminator}`;
}
