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

import { shortRef, targetSafeRefs } from "./display-identity.ts";
import { notFoundRefusal } from "./refusal-text.ts";
import { cleanLine, type GitContext } from "./protocol.ts";

/** A live session, as the resolver needs to see it. */
export type SessionParticipant = {
	/** Display name of the session (usually a short session id). */
	name: string;
	/** Full session uuid. */
	id: string;
	/** 32-hex instance id of the registration. */
	instanceId: string;
	/** Working directory, shown in an ambiguity refusal when known. */
	cwd?: string;
	/** Git context for the cwd, shown in an ambiguity refusal when known. */
	git?: GitContext | null;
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
	| {
			kind: "session";
			name: string;
			ref: string;
			branch?: string | null;
			head?: string;
			cwd?: string;
	  }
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
	return shortRef(instanceId);
}

/** `name [ref]` form: the name plus an instance-id prefix. */
const NAMED_REF = /^(.*\S)\s+\[([0-9a-f]{6,32})\]$/;
/** A bare hex string of 6..32 chars is an instance-id prefix. */
const HEX_PREFIX = /^[0-9a-f]{6,32}$/;
/** An unqualified target beginning with `pueue:` names a subagent run, so
 * it is reserved and never falls back to a peer name (spec story 50). */
const RESERVED_TASK_PREFIX = /^pueue:/i;
const RUN_REFERENCE = /^(?:pueue:)?\d+$/i;

/** True when `target` begins with the reserved subagent prefix. */
export function isReservedTaskTarget(target: string): boolean {
	return RESERVED_TASK_PREFIX.test(target.trim().replace(/^@/, ""));
}

/** The session matches a target can hit, each tier in precedence order. */
export type SessionTiers = {
	/** Full uuid, full instance id, or qualified `name [ref]`. */
	explicit: SessionParticipant[];
	/** Bare exact name, outside the reserved `pueue:` namespace. */
	named: SessionParticipant[];
	/** Instance-id prefix; may match more than one session. */
	prefix: SessionParticipant[];
};

const NO_TIERS: SessionTiers = { explicit: [], named: [], prefix: [] };

/**
 * The one session-matching predicate (spec: one target grammar). It
 * handles exact names, full uuids, full instance ids, `name [ref]`,
 * instance-id prefixes, and exact-identifier precedence, and both the
 * peer delivery service and the route resolver call it, so a grammar
 * change is one edit and both surfaces move together (spec story 39).
 *
 * The tiers are returned rather than collapsed to a winner because the
 * route resolver interleaves them with subagent matching: a `pueue:`
 * subagent target outranks a bare session name, and a numeric task id
 * outranks an instance-id prefix. The delivery service, which has no
 * subagents, collapses the tiers in order with {@link matchSession}.
 */
export function sessionTiers(target: string, sessions: readonly SessionParticipant[]): SessionTiers {
	const wanted = target.trim().replace(/^@/, "");
	if (!wanted) return NO_TIERS;

	const named = NAMED_REF.exec(wanted);
	const explicit = sessions.filter((session) => {
		if (named) return session.name === named[1] && session.instanceId.startsWith(named[2]);
		return session.id === wanted || session.instanceId === wanted;
	});
	if (explicit.length > 0) return { explicit, named: [], prefix: [] };

	// A bare `pueue:` target is reserved for a subagent run, so it cannot
	// match an exact bare session name (spec story 50).
	const bare = isReservedTaskTarget(wanted) ? [] : sessions.filter((session) => session.name === wanted);
	if (bare.length > 0) return { explicit: [], named: bare, prefix: [] };

	const prefix = HEX_PREFIX.test(wanted) ? sessions.filter((session) => session.instanceId.startsWith(wanted)) : [];
	return { explicit: [], named: [], prefix };
}

/** The result of matching a target against sessions only. */
export type SessionMatch =
	| { kind: "one"; session: SessionParticipant }
	| { kind: "many"; sessions: SessionParticipant[] }
	| { kind: "none" };

/**
 * Match a target against sessions only: explicit identity, then bare
 * name, then instance-id prefix. The peer delivery service uses this; it
 * never resolves task ids or subagent name stems, and a bare `pueue:`
 * target never matches a peer name (spec stories 33-37, 50).
 */
export function matchSession(target: string, sessions: readonly SessionParticipant[]): SessionMatch {
	const tiers = sessionTiers(target, sessions);
	const pool = tiers.explicit.length > 0 ? tiers.explicit : tiers.named.length > 0 ? tiers.named : tiers.prefix;
	if (pool.length === 1) return { kind: "one", session: pool[0]! };
	if (pool.length > 1) return { kind: "many", sessions: pool };
	return { kind: "none" };
}

function sessionCandidate(
	session: SessionParticipant,
	participants: readonly SessionParticipant[],
): TargetCandidate {
	return sessionCandidates([session], undefined, participants)[0]!;
}

/**
 * Build the ambiguity candidates for sessions. `gitFor` is asked only for
 * the sessions that are actually ambiguous, so an exact match never pays
 * for a git probe; a session that already carries `git` keeps it.
 *
 * `participants` is the set the refs are made safe against, and defaults to
 * the sessions being rendered. Two sessions that share a name can also
 * share the first eight instance-id characters, and a ref computed in
 * isolation would then print the same `name [ref]` twice - a candidate the
 * reader cannot use. Passing the whole live set keeps each printed ref
 * addressable (display-identity.ts grows the ref until it is unique).
 */
export function sessionCandidates(
	sessions: readonly SessionParticipant[],
	gitFor?: (cwd: string | undefined) => GitContext | null,
	participants: readonly SessionParticipant[] = sessions,
): TargetCandidate[] {
	const refs = targetSafeRefs(participants);
	return sessions.map((session) => {
		const git = session.git ?? (session.cwd ? (gitFor?.(session.cwd) ?? null) : null);
		return {
			kind: "session",
			name: session.name,
			ref: refs.get(session.instanceId) ?? targetRef(session.instanceId),
			...(session.cwd ? { cwd: session.cwd } : {}),
			...(git ? { branch: git.branch, head: git.head } : {}),
		};
	});
}

function subagentCandidate(subagent: SubagentParticipant): TargetCandidate {
	return {
		kind: "subagent",
		taskId: subagent.taskId,
		...(subagent.agentName ? { agentName: subagent.agentName } : {}),
	};
}

/** Format one session candidate: `name [ref]` with branch context and cwd
 * when known (ADR-0011), so two sessions that share a name can be told
 * apart without opening each one. */
export function formatTargetCandidate(candidate: TargetCandidate): string {
	if (candidate.kind === "subagent") return `subagent ${candidate.taskId}`;
	const branch = candidate.branch !== undefined ? ` ${cleanLine(candidate.branch ?? "detached", 80)}@${(candidate.head ?? "").slice(0, 8)}` : "";
	const cwd = candidate.cwd ? ` cwd=${cleanLine(candidate.cwd, 120)}` : "";
	return `${cleanLine(candidate.name, 64)} [${candidate.ref}]${branch}${cwd}`;
}

/** The ambiguity refusal both surfaces share (spec story 37). */
export function ambiguousSessionReason(candidates: readonly TargetCandidate[]): string {
	return `Ambiguous session; use name [ref]: ${candidates.map(formatTargetCandidate).join(", ")}`;
}

function unknown(reason: string, candidates: TargetCandidate[] = []): ResolvedTarget {
	return { kind: "unknown", reason, candidates };
}

/** The not-found reason for a target. A run reference (`42`, `pueue:42`)
 * gets the SHORT reason: the caller in `routePeerSendTarget` appends the
 * accepted-forms sentence to it, so a full refusal here would repeat that
 * sentence twice. */
function notFoundReason(wanted: string, sessions: readonly SessionParticipant[]): string {
	return isRunReference(wanted) ? `No live peer matches "${wanted}"` : notFoundRefusal(wanted, sessions, sessions);
}

function ambiguous(candidates: TargetCandidate[]): ResolvedTarget {
	return unknown(ambiguousSessionReason(candidates), candidates);
}

/** Subagent ambiguity keeps its own wording: the fix is a task id, not a
 * `name [ref]`. */
function ambiguousSubagent(matches: readonly SubagentParticipant[]): ResolvedTarget {
	return unknown(
		`Ambiguous subagent; use the task id: ${matches.map((subagent) => String(subagent.taskId)).join(", ")}`,
		matches.map(subagentCandidate),
	);
}

function byTaskId(taskId: number, subagents: readonly SubagentParticipant[]): SubagentParticipant[] {
	return subagents.filter((subagent) => subagent.taskId === taskId);
}

function byStem(stem: string, subagents: readonly SubagentParticipant[]): SubagentParticipant[] {
	return subagents.filter(
		(subagent) => typeof subagent.agentName === "string" && subagent.agentName.toLowerCase().startsWith(stem),
	);
}

/** Resolve a subagent stem or task id that has already been stripped of
 * the reserved `pueue:` prefix. */
function resolveSubagent(rest: string, subagents: readonly SubagentParticipant[]): ResolvedTarget | null {
	if (/^\d+$/.test(rest) && Number.isSafeInteger(Number(rest))) {
		const byId = byTaskId(Number(rest), subagents);
		if (byId.length === 1) return { kind: "subagent", subagent: byId[0]! };
	}
	const stem = rest.toLowerCase();
	const matches = stem ? byStem(stem, subagents) : [];
	if (matches.length === 1) return { kind: "subagent", subagent: matches[0]! };
	if (matches.length > 1) return ambiguousSubagent(matches);
	return null;
}

/**
 * Resolve a target string against the known participants.
 *
 * Target forms: exact session name, full session uuid, `name [ref]`,
 * instance id, instance-id prefix, Pueue id (`42` or `pueue:42`), and an
 * agent-name stem that matches exactly one subagent (`scout` or
 * `pueue:scout`).
 *
 * Precedence, in order (spec: one target grammar):
 *  1. explicit exact session identity (full uuid, full instance id,
 *     `name [ref]`);
 *  2. an unqualified `pueue:` subagent target, with no fallback to a peer
 *     name;
 *  3. an exact bare session name outside the reserved `pueue:` namespace;
 *  4. an unprefixed numeric task id;
 *  5. a matching session instance-id prefix (multiple matches are an
 *     ambiguity, never a fall-through to a stem);
 *  6. an unprefixed subagent name stem.
 *
 * Exact session identities win over task ids, numeric task ids win over
 * session prefixes, and session prefixes win over agent-name stems.
 */
export type ResolveTargetOptions = {
	/**
	 * Which session forms may match. "all" (default) is the full grammar;
	 * "exact" keeps only the explicit exact identities and the exact bare
	 * name, so a caller that has not loaded its task list cannot be
	 * answered by an instance-id prefix that a task id outranks.
	 */
	sessionForms?: "all" | "exact";
};

export function resolveTarget(target: string, participants: ParticipantSet, options: ResolveTargetOptions = {}): ResolvedTarget {
	const wanted = target.trim().replace(/^@/, "");
	if (!wanted) return unknown("Target is required");

	const sessions = participants.sessions;
	const subagents = participants.subagents ?? [];
	const tiers = sessionTiers(wanted, sessions);
	const prefixes = options.sessionForms === "exact" ? [] : tiers.prefix;

	// (1) Explicit exact session identity.
	if (tiers.explicit.length === 1) return { kind: "session", session: tiers.explicit[0]! };
	if (tiers.explicit.length > 1)
		return ambiguous(tiers.explicit.map((session) => sessionCandidate(session, sessions)));

	// (2) An unqualified `pueue:` subagent target. It never falls back to
	// a peer name, so a peer literally named `pueue:42` is reached by
	// `pueue:42 [ref]`, its full uuid or its full instance id instead.
	if (isReservedTaskTarget(wanted)) {
		const routed = resolveSubagent(wanted.replace(RESERVED_TASK_PREFIX, ""), subagents);
		if (routed) return routed;
		return unknown(notFoundReason(wanted, sessions));
	}

	// (3) An exact bare session name.
	if (tiers.named.length === 1) return { kind: "session", session: tiers.named[0]! };
	if (tiers.named.length > 1)
		return ambiguous(tiers.named.map((session) => sessionCandidate(session, sessions)));

	// (4) An unprefixed numeric task id.
	if (/^\d+$/.test(wanted) && Number.isSafeInteger(Number(wanted))) {
		const byId = byTaskId(Number(wanted), subagents);
		if (byId.length === 1) return { kind: "subagent", subagent: byId[0]! };
	}

	// (5) A session instance-id prefix. Several matches are an ambiguity,
	// never a fall-through to a stem.
	if (prefixes.length === 1) return { kind: "session", session: prefixes[0]! };
	if (prefixes.length > 1)
		return ambiguous(prefixes.map((session) => sessionCandidate(session, sessions)));

	// (6) An unprefixed subagent name stem.
	const stem = wanted.toLowerCase();
	const byStemMatches = stem ? byStem(stem, subagents) : [];
	if (byStemMatches.length === 1) return { kind: "subagent", subagent: byStemMatches[0]! };
	if (byStemMatches.length > 1) return ambiguousSubagent(byStemMatches);

	return unknown(notFoundReason(wanted, sessions));
}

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
