// awaiting-prompt.ts
//
// The state between session start and the first user prompt: the session is
// live and reachable, but has no task yet. The flag rides the peer
// registration as `awaitingFirstPrompt` so `peer action="peers"` and the
// presence lines can show it, and the peer tool guidance tells agents not
// to ping a session that has not been given anything to do. It is
// informational only - delivery is never gated on it.

interface SessionEntryLike {
	type?: unknown;
	message?: { role?: unknown } | null;
}

/** True while the session file holds no user-role message yet. Peer
 * messages arrive as `custom_message` entries, so they never count, and a
 * resumed session keeps the answer its file already gives. */
export function sessionHasUserPrompt(entries: readonly unknown[]): boolean {
	return entries.some((entry) => {
		if (typeof entry !== "object" || entry === null) return false;
		const candidate = entry as SessionEntryLike;
		return candidate.type === "message" && candidate.message?.role === "user";
	});
}
