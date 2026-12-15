// run-identity.ts — a dispatched subagent tells its parent which peer
// identity it registered under (#219).
//
// A child runner registers itself in the shared peer registry, but the
// registration is keyed by a session uuid and a random 32-hex instance
// id. The parent holds only the Pueue id (`pueue:42`), so it cannot map
// "my child" to "that peer" — and a parent that wants to hand work back
// to a running child has no address for it.
//
// The identity travels on the control channel instead: the parent already
// mints a per-run control inbox and injects its path into the child via
// PI_AGENT_INBOX. The child publishes its identity into that inbox, and
// the parent reads it back. The peer registration file format is
// unchanged — nothing here writes to the registry.
//
// Seam: callers learn publishRunIdentity (child side) and
// readRunIdentity / resolveRunPeer (parent side). Everything else —
// the file layout, the atomic write, the causes a read can fail for —
// stays inside.

import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlInboxClosed } from "./control-inbox.ts";
import {
	resolveTarget,
	type SessionParticipant,
	type SubagentParticipant,
	type TargetCandidate,
} from "../peer/target-resolver.ts";

/** The file inside a control inbox that holds the run's peer identity. */
export const RUN_IDENTITY_FILE = "identity.json";

/** The most an identity may weigh. The real file is ~150 bytes; the cap
 * exists so a run cannot make its parent read an arbitrary blob. */
const MAX_IDENTITY_BYTES = 4 * 1024;

/** The identity a child publishes: the peer registration it created. */
export type RunIdentity = {
	/** The peer's instance id — the registry key, and the address the
	 * parent uses to reach the child over the peer socket. */
	instanceId: string;
	/** The child's session id. */
	sessionId: string;
	/** The child's peer name (the session name, or an id prefix). */
	name: string;
};

/** Why a published identity could not be read. Each cause has a different
 * fix, so they are distinguished rather than merged into one "unknown". */
export type RunIdentityCause =
	/** The control inbox does not exist — a shell task, or a dispatch that
	 * never opened one. */
	| "no-inbox"
	/** The run is still going and has not published an identity yet. */
	| "not-published"
	/** The run finished (the inbox is closed) without publishing one. */
	| "closed"
	/** The file exists but does not carry a usable identity. */
	| "malformed";

export type RunIdentityResult =
	| { ok: true; identity: RunIdentity }
	| { ok: false; cause: RunIdentityCause; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a published identity. A file that does not carry the three
 * fields is malformed, not missing — the two have different causes. */
export function parseRunIdentity(value: unknown): RunIdentity | null {
	if (!isRecord(value)) return null;
	const { instanceId, sessionId, name } = value;
	if (typeof instanceId !== "string" || !/^[0-9a-f]{32}$/.test(instanceId)) return null;
	if (typeof sessionId !== "string" || sessionId === "") return null;
	if (typeof name !== "string" || name === "") return null;
	return { instanceId, sessionId, name };
}

/** Publish this run's peer identity into its control inbox (child side).
 *
 * Written atomically — a temp file plus a rename — so a parent that
 * reads the file never sees a half-written identity. The rename is the
 * only step the parent can observe, so it is the publication.
 *
 * Refuses rather than throws on a bad inbox: a child that cannot publish
 * must still be able to run its task. */
export function publishRunIdentity(inboxDir: string, identity: RunIdentity): { ok: true } | { ok: false; reason: string } {
	const parsed = parseRunIdentity(identity);
	if (!parsed) return { ok: false, reason: "refusing to publish an unusable peer identity" };
	if (!existsSync(inboxDir)) return { ok: false, reason: `control inbox does not exist: ${inboxDir}` };
	const target = join(inboxDir, RUN_IDENTITY_FILE);
	const temp = join(inboxDir, `.${RUN_IDENTITY_FILE}.tmp-${process.pid}`);
	try {
		writeFileSync(temp, `${JSON.stringify(parsed)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temp, target);
		return { ok: true };
	} catch (error) {
		try {
			rmSync(temp, { force: true });
		} catch {
			// The temp file is already gone or unreachable; the original
			// failure is the one worth reporting.
		}
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Remove a published run identity from its control inbox.
 *
 * A parent resolves the address in this file, so an identity that no
 * longer has a registration behind it must not stay behind: the parent
 * would keep sending to a peer that is gone. The file is removed only;
 * the inbox itself is left alone. */
export function clearRunIdentity(inboxDir: string): { ok: true } | { ok: false; reason: string } {
	const target = join(inboxDir, RUN_IDENTITY_FILE);
	try {
		rmSync(target, { force: true });
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** Read a run's published peer identity (parent side).
 *
 * The three refusals are kept apart because the caller acts on them
 * differently: a missing inbox is a dispatch that never had one, an
 * unpublished identity means "ask again in a moment", and a closed inbox
 * means the run is over and will never publish one. */
export function readRunIdentity(inboxDir: string): RunIdentityResult {
	if (!existsSync(inboxDir)) {
		return { ok: false, cause: "no-inbox", reason: `control inbox does not exist: ${inboxDir}` };
	}
	const path = join(inboxDir, RUN_IDENTITY_FILE);
	// The child writes this file, so read it the way the registry reads a
	// registration: no symlink, a real file, and a size the format allows.
	// A run that plants something else is malformed, not a crash.
	if (existsSync(path)) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(path);
		} catch (error) {
			return {
				ok: false,
				cause: "malformed",
				reason: `published identity is not readable: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_IDENTITY_BYTES) {
			return { ok: false, cause: "malformed", reason: "published identity is not a regular file within the size limit" };
		}
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			return {
				ok: false,
				cause: "malformed",
				reason: `published identity is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		const identity = parseRunIdentity(raw);
		if (!identity) {
			return { ok: false, cause: "malformed", reason: "published identity does not carry an instance id, session id and name" };
		}
		return { ok: true, identity };
	}
	if (controlInboxClosed(inboxDir)) {
		return { ok: false, cause: "closed", reason: "the run finished without publishing a peer identity" };
	}
	return { ok: false, cause: "not-published", reason: "the run has not published a peer identity yet" };
}

/** The session participant a published identity names. */
export function runIdentitySession(identity: RunIdentity): SessionParticipant {
	return { name: identity.name, id: identity.sessionId, instanceId: identity.instanceId };
}

/** The identity lookup the parent supplies: a Pueue id in, the run's
 * published identity (or the reason there is none) out. Kept as a
 * callback so this module stays free of the control-inbox and delivery
 * code that produces it. */
export type RunIdentityLookup = (taskId: number) => { identity: RunIdentity } | { reason: string };

/** A target resolved far enough to be messaged: a live session, or a
 * subagent whose published identity names the peer the parent should
 * address. `via` records which side of the namespace answered, so a
 * caller can say "that was your subagent" rather than "that was a
 * session". */
export type RunPeerResolution =
	| { ok: true; session: SessionParticipant; via: "session" | "subagent" }
	| { ok: false; reason: string; candidates: TargetCandidate[] };

/** Resolve a target to a peer the parent can message (#219).
 *
 * The target grammar is the shared resolver's (#218): the same string
 * means the same thing here as in `peer send` and `subagent`. What this
 * adds is the second hop — a subagent route is followed through the
 * identity the child published, so `pueue:42` becomes the peer identity
 * of the process actually running that task.
 *
 * Every failure is a refusal with a reason, never an exception: an
 * unknown target, a subagent that has not published yet, and a run that
 * finished without publishing are all answers the caller can act on. */
export function resolveRunPeer(
	target: string,
	deps: {
		sessions: SessionParticipant[];
		subagents: SubagentParticipant[];
		identityOf: RunIdentityLookup;
	},
): RunPeerResolution {
	const resolved = resolveTarget(target, { sessions: deps.sessions, subagents: deps.subagents });
	if (resolved.kind === "session") return { ok: true, session: resolved.session, via: "session" };
	if (resolved.kind === "unknown") return { ok: false, reason: resolved.reason, candidates: resolved.candidates };
	const looked = deps.identityOf(resolved.subagent.taskId);
	if ("reason" in looked) {
		return {
			ok: false,
			reason: `pueue:${resolved.subagent.taskId} cannot be addressed as a peer: ${looked.reason}`,
			candidates: [],
		};
	}
	return { ok: true, session: runIdentitySession(looked.identity), via: "subagent" };
}
