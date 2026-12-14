import type { Peer } from "./protocol.ts";

/**
 * The registration as the peers can read it.
 *
 * The peers read the registration file, so a write that failed - or one
 * that left a stale copy behind - leaves them on the old name. Reading it
 * back is the only way to know what they will resolve, so this module
 * keeps that readable copy and reports when it changed.
 *
 * The readable copy is the truth, whatever it says: when the write only
 * reached one location, or the newer copy disappeared, the peers fall
 * back to an older registration and resolve THAT name. So the copy is
 * kept even when its name differs from the one this session intends.
 *
 * A registration that no longer reads back is remembered as nothing: the
 * published identity must never name a peer the registry cannot show.
 */
export type PublishedReg = {
	/** The registration the peers can read, or null when none did. */
	readonly current: Peer | null;
	/** Record the readable copy. Returns true when it changed. */
	record(instanceId: string): boolean;
	/** Forget the readable copy, e.g. when the peer is removed. */
	clear(): void;
};

/** A published registration backed by the registry read-back. */
export function createPublishedReg(
	read: (instanceId: string) => Peer | null,
): PublishedReg {
	let onDisk: Peer | null = null;
	return {
		get current() {
			return onDisk;
		},
		record(instanceId: string): boolean {
			const next = read(instanceId) ?? null;
			const changed =
				next === null
					? onDisk !== null
					: onDisk === null ||
						onDisk.name !== next.name ||
						onDisk.id !== next.id ||
						onDisk.instanceId !== next.instanceId;
			onDisk = next;
			return changed;
		},
		clear() {
			onDisk = null;
		},
	};
}
