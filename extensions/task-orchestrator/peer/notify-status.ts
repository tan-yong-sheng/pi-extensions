// Peer idle-status helpers (ADR-0011). SDK-free and unit-testable: the notify
// frame's one-line status, its rendering, and the ambiguity label that names
// each candidate's branch and directory. service.ts stays the only place that
// knows about connections; this module only formats and validates.

import {
	cleanLine,
	codePointLength,
	isWellFormedText,
	NOTIFY_STATUS_MAX_CHARS,
	validTimestamp,
} from "./protocol.ts";
import type { GitContext, NotifyFrame, Peer } from "./protocol.ts";
import { formatTargetCandidate, type DisplayPeer } from "./display-identity.ts";

/** A status is a single line, so the first line of the assistant's last text
 * is the whole of it. Returns undefined for an empty or whitespace-only one. */
export function oneLine(value: string): string | undefined {
	const line = cleanLine(value.split("\n", 1)[0] ?? "", NOTIFY_STATUS_MAX_CHARS);
	return line.length > 0 ? line : undefined;
}

/** The status a notify frame carries, or undefined when there is nothing worth
 * sending. Keeps the frame valid under `isNotify` by construction. */
export function notifyStatus(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const line = cleanLine(value, NOTIFY_STATUS_MAX_CHARS);
	if (!line || !isWellFormedText(line) || codePointLength(line) > NOTIFY_STATUS_MAX_CHARS) {
		return undefined;
	}
	return line;
}

export function notifyFrame(
	kind: "idle" | "busy",
	at: number,
	requestId: string,
	status?: string,
): NotifyFrame {
	const line = notifyStatus(status);
	return { v: 2, type: "notify", requestId, kind, at, ...(line ? { status: line } : {}) };
}

export type NotifyNote = {
	ref: string;
	kind: "idle" | "busy";
	at: number;
	status?: string;
};

export function notifyNote(sender: { ref: string }, frame: NotifyFrame): NotifyNote {
	return {
		ref: sender.ref,
		kind: frame.kind,
		at: frame.at,
		...(frame.status ? { status: frame.status } : {}),
	};
}

export type NotifyInboxRow = {
	instanceId: string;
	ref: string;
	kind: "idle" | "busy";
	at: number;
	status?: string;
};

export function notifyInboxRow(instanceId: string, note: NotifyNote): NotifyInboxRow {
	return {
		instanceId,
		ref: note.ref,
		kind: note.kind,
		at: note.at,
		...(note.status ? { status: note.status } : {}),
	};
}

/** The ` lastNotify=idle@<iso> "status"` suffix a peer row shows. */
export function notifySuffix(note: NotifyNote): string {
	const stamp = validTimestamp(note.at) ? new Date(note.at).toISOString() : "invalid";
	const status = note.status ? ` "${cleanLine(note.status, NOTIFY_STATUS_MAX_CHARS)}"` : "";
	return ` lastNotify=${note.kind}@${stamp}${status}`;
}

/** One candidate in an ambiguity error: the target-safe identity, branch and
 * cwd, so two sessions that share a name can be told apart without opening
 * each one. */
export function peerCandidate(
	peer: Peer,
	git: GitContext | null | undefined,
	participants: readonly DisplayPeer[] = [peer],
): string {
	const branch = git ? ` ${git.branch ?? "detached"}@${git.head.slice(0, 8)}` : "";
	const identity = formatTargetCandidate(peer, participants);
	return `${identity}${branch} cwd=${cleanLine(peer.cwd, 120)}`;
}

export function ambiguityError(
	matches: Peer[],
	gitContext: ((cwd: string) => GitContext | null) | undefined,
	participants?: readonly DisplayPeer[],
): string {
	const set = participants ?? matches;
	const candidates = matches
		.map((peer) => peerCandidate(peer, gitContext?.(peer.cwd), set))
		.join(", ");
	return `Ambiguous session; use name [ref]: ${candidates}`;
}
