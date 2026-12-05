// target-resolver.ts
//
// The one place that answers "which live participant is this target?".
//
// Seam: pure resolution. Callers hand in the participants they know
// (live session registrations plus their own subagent tasks) and get back
// a route — a session, a subagent, or unknown with a reason. Nothing here
// reads files, opens sockets, or calls Pueue: the participant set is the
// caller's business, so the same function serves `peer send` and the
// `subagent` control channel.
//
// Why one module: the two messaging tools used to carry separate target
// grammars with separate error wording, so a target that worked in one
// failed in the other. The grammar now lives here, once
// (docs/specs/peer-subagent-addressing.md).

import { notFoundRefusal } from "./refusal-text.ts";

/** A live session, as the resolver needs to see it. */
export type SessionParticipant = {
	/** Display name of the session (usually a short session id). */
	name: string;
	/** Full session uuid. */
	id: string;
	/** 32-hex instance id of the registration. */
	instanceId: string;
};

/** A subagent task, as the resolver needs to see it. */
export type SubagentParticipant = {
	/** Pueue task id of the subagent run. */
	taskId: number;
	/** Agent name the task was dispatched with, when known. */
	agentName?: string;
};

/** One candidate when a target matches more than one participant. */
export type TargetCandidate =
	| { kind: "session"; name: string; ref: string }
	| { kind: "subagent"; taskId: number; agentName?: string };

/** The route a target resolved to. */
export type ResolvedTarget =
	| { kind: "session"; session: SessionParticipant }
	| { kind: "subagent"; subagent: SubagentParticipant }
	| { kind: "unknown"; reason: string; candidates: TargetCandidate[] };

export type ParticipantSet = {
	sessions: SessionParticipant[];
	subagents?: SubagentParticipant[];
};

/** Short ref shown next to a session name: first 8 chars of the instance id. */
export function targetRef(instanceId: string): string {
	return instanceId.slice(0, 8);
}

/** `name [ref]` form: the name plus an instance-id prefix. */
const NAMED_REF = /^(.*\S)\s+\[([0-9a-f]{6,32})\]$/;
/** A bare hex string of 6..32 chars is an instance-id prefix. */
const HEX_PREFIX = /^[0-9a-f]{6,32}$/;

function sessionCandidate(session: SessionParticipant): TargetCandidate {
	return { kind: "session", name: session.name, ref: targetRef(session.instanceId) };
}

function subagentCandidate(subagent: SubagentParticipant): TargetCandidate {
	return {
		kind: "subagent",
		taskId: subagent.taskId,
		...(subagent.agentName ? { agentName: subagent.agentName } : {}),
	};
}

/** Format the candidate list the way the peer tool already phrased it. */
function ambiguousSession(candidates: TargetCandidate[]): string {
	return `Ambiguous session; use name [ref]: ${candidates
		.map((candidate) =>
			candidate.kind === "session"
				? `${candidate.name} [${candidate.ref}]`
				: `subagent ${candidate.taskId}`,
		)
		.join(", ")}`;
}

/**
 * Resolve a target string against the known participants.
 *
 * Target forms: exact session name, full session uuid, `name [ref]`,
 * instance id, instance-id prefix, Pueue id (`42` or `pueue:42`), and an
 * agent-name stem that matches exactly one subagent (`scout` or
 * `pueue:scout`).
 *
 * Precedence, in order:
 *  1. exact session matches (name, uuid, instance id, `name [ref]`);
 *  2. a numeric target that is a live subagent task id;
 *  3. an agent-name stem that matches exactly one subagent;
 *  4. an instance-id prefix across sessions.
 *
 * Exact session names beat instance-id prefixes: a session name is a short
 * hex string, so the prefix rule would otherwise swallow it (PR #217).
 */
export function resolveTarget(target: string, participants: ParticipantSet): ResolvedTarget {
	const wanted = target.trim().replace(/^@/, "");
	if (!wanted) return { kind: "unknown", reason: "Target is required", candidates: [] };

	const sessions = participants.sessions;
	const subagents = participants.subagents ?? [];

	const named = NAMED_REF.exec(wanted);
	const exactSessions = sessions.filter((session) => {
		if (named) return session.name === named[1] && session.instanceId.startsWith(named[2]);
		return session.name === wanted || session.id === wanted || session.instanceId === wanted;
	});
	if (exactSessions.length === 1) return { kind: "session", session: exactSessions[0]! };
	if (exactSessions.length > 1) {
		return {
			kind: "unknown",
			reason: ambiguousSession(exactSessions.map(sessionCandidate)),
			candidates: exactSessions.map(sessionCandidate),
		};
	}

	// A numeric target names a subagent task. Checked after exact session
	// names so a session whose name is all digits still wins.
	// The pueue: prefix is part of the subagent grammar, so it is stripped
	// before both the task-id and the agent-stem lookups.
	const numeric = wanted.replace(/^pueue:/i, "");
	if (/^\d+$/.test(numeric) && Number.isSafeInteger(Number(numeric))) {
		const byId = subagents.filter((subagent) => subagent.taskId === Number(numeric));
		if (byId.length === 1) return { kind: "subagent", subagent: byId[0]! };
	}

	const stem = numeric.toLowerCase();
	const byStem = subagents.filter(
		(subagent) =>
			typeof subagent.agentName === "string" && subagent.agentName.toLowerCase().startsWith(stem),
	);
	if (byStem.length === 1) return { kind: "subagent", subagent: byStem[0]! };
	if (byStem.length > 1) {
		return {
			kind: "unknown",
			reason: `Ambiguous subagent; use the task id: ${byStem
				.map((subagent) => String(subagent.taskId))
				.join(", ")}`,
			candidates: byStem.map(subagentCandidate),
		};
	}

	if (HEX_PREFIX.test(wanted)) {
		const prefixed = sessions.filter((session) => session.instanceId.startsWith(wanted));
		if (prefixed.length === 1) return { kind: "session", session: prefixed[0]! };
		if (prefixed.length > 1) {
			return {
				kind: "unknown",
				reason: ambiguousSession(prefixed.map(sessionCandidate)),
				candidates: prefixed.map(sessionCandidate),
			};
		}
	}

	return {
		kind: "unknown",
		// A run reference (`42`, `pueue:42`) gets the SHORT reason: the
		// caller in `routePeerSendTarget` appends the accepted-forms
		// sentence to it, so a full refusal here would repeat that
		// sentence twice.
		reason: isRunReference(wanted)
			? `No live peer matches "${wanted}"`
			: notFoundRefusal(wanted, sessions.map((session) => session.name)),
		candidates: [],
	};
}

const RUN_REFERENCE = /^(?:pueue:)?\d+$/i;

/** True when `target` names a run by its Pueue id: `42` or `pueue:42`. */
export function isRunReference(target: string): boolean {
	return RUN_REFERENCE.test(target.trim().replace(/^@/, ""));
}

/** True when `target` could be the agent-name stem of a run.
 *
 * The resolver's stem branch is `agentName.toLowerCase().startsWith(stem)`,
 * and agent names come from the agent registry rather than from Pueue, so
 * they stay knowable while this session's task list does not. Callers use
 * this only when the task list is unavailable, where an unknown target must
 * not be reported as "no live peer matches". */
export function couldBeRunStem(target: string, agentNames: readonly string[]): boolean {
	const wanted = target.trim().replace(/^@/, "");
	const stem = wanted.replace(/^pueue:/i, "").toLowerCase();
	if (stem === "" || agentNames.length === 0) return false;
	return agentNames.some((name) => name.toLowerCase().startsWith(stem));
}
