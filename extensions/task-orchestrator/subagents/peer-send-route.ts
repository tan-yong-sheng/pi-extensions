// peer-send-route.ts — decide where a `peer send` target goes (#220).
//
// Seam: pure routing. The caller hands in the participants it knows — the
// live peer sessions and this session's own subagent tasks — and learns
// one of three answers:
//   - "peer":    an ordinary session target; the caller keeps its existing
//                peer-socket path untouched.
//   - "subagent": the target names one of this session's subagents; the
//                caller delivers it down that run's control inbox as a
//                mid-run steer.
//   - "refused": the target looks like a subagent id but is not one of this
//                session's runs, so the peer path would answer with a
//                session-only "no live peer matches" that hides the
//                subagent grammar. The refusal names the valid forms.
//
// The grammar itself is not here: it is the shared resolver from #218
// (peer/target-resolver.ts), so `peer send` and the `subagent` control
// channel cannot drift apart again.

import { resolveTarget, type ParticipantSet } from "../peer/target-resolver.ts";

/** Where a `peer send` target should be delivered. */
export type PeerSendRoute =
	| { kind: "peer" }
	| { kind: "subagent"; taskId: number }
	| { kind: "refused"; reason: string };

/** A target that names a Pueue task rather than a session: `42` or
 * `pueue:42`. Only these get the subagent-aware refusal; every other
 * unknown target keeps the peer path's own error, so session-target
 * behaviour is unchanged (spec: peer-subagent-addressing.md). */
const PUEUE_TARGET = /^(?:pueue:)?\d+$/i;

/** The valid target forms, named once so every refusal teaches the same
 * grammar. */
const TARGET_FORMS =
	"Valid targets: a session name, a full session uuid, name [ref], an instance id, " +
	"an instance-id prefix, or pueue:<id> of one of this session's running subagents.";

/**
 * Route one `peer send` target.
 *
 * Precedence comes from the shared resolver: an exact session name wins
 * over a numeric task id, so a session that happens to be named like a
 * task id is still addressed as a session.
 */
export function routePeerSendTarget(target: string, participants: ParticipantSet): PeerSendRoute {
	const resolved = resolveTarget(target, participants);
	if (resolved.kind === "subagent") return { kind: "subagent", taskId: resolved.subagent.taskId };
	if (resolved.kind === "session") return { kind: "peer" };

	const wanted = target.trim().replace(/^@/, "");
	// An ambiguous agent-name stem names subagent candidates; surface them
	// instead of letting the peer path report "no live peer matches".
	if (resolved.candidates.some((candidate) => candidate.kind === "subagent")) {
		return { kind: "refused", reason: resolved.reason };
	}
	if (PUEUE_TARGET.test(wanted)) {
		return { kind: "refused", reason: `${resolved.reason}. ${TARGET_FORMS}` };
	}
	return { kind: "peer" };
}
