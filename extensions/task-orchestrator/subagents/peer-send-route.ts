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

import { couldBeRunStem, isRunReference, resolveTarget, type ParticipantSet } from "../peer/target-resolver.ts";

/** The participant set a `peer send` is routed against.
 *
 * `subagentsUnavailable` says the caller could not list this session's
 * subagents (Pueue down, daemon stopped). The subagent branch of the
 * grammar is then unusable, so a target that could be a subagent is
 * refused with that reason instead of a misleading "no live peer". */
export type SendParticipantSet = ParticipantSet & {
	subagentsUnavailable?: boolean;
	/** Agent names from the registry, used to recognise an agent-name stem
	 * while the subagent list is unavailable. */
	agentNames?: readonly string[];
};

/** Where a `peer send` target should be delivered. */
export type PeerSendRoute =
	| { kind: "peer" }
	| { kind: "subagent"; taskId: number }
	| { kind: "refused"; reason: string };

/** A target that could name a run rather than a session: `42`, `pueue:42`,
 * or — only while the subagent list is unreadable — the stem of a known
 * agent name. Every other unknown target keeps the peer path's own error,
 * so session-target behaviour is unchanged (spec:
 * peer-subagent-addressing.md). */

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
 *
 * When the caller could not list its subagents, the subagent branch of
 * the grammar is unusable. A target that could be a subagent is refused
 * with that reason; every other target stays on the peer path, so a
 * Pueue outage never blocks ordinary peer messages.
 */
export function routePeerSendTarget(target: string, participants: SendParticipantSet): PeerSendRoute {
	const resolved = resolveTarget(target, participants);
	if (resolved.kind === "subagent") return { kind: "subagent", taskId: resolved.subagent.taskId };
	if (resolved.kind === "session") return { kind: "peer" };

	const wanted = target.trim().replace(/^@/, "");
	// An ambiguous agent-name stem names subagent candidates; surface them
	// instead of letting the peer path report "no live peer matches".
	if (resolved.candidates.some((candidate) => candidate.kind === "subagent")) {
		return { kind: "refused", reason: resolved.reason };
	}
	if (isRunReference(wanted) || (participants.subagentsUnavailable === true && couldBeRunStem(wanted, participants.agentNames ?? []))) {
		if (participants.subagentsUnavailable) {
			return { kind: "refused", reason: `Cannot list this session's subagents right now, so "${wanted}" cannot be resolved.` };
		}
		return { kind: "refused", reason: `${resolved.reason}. ${TARGET_FORMS}` };
	}
	return { kind: "peer" };
}
