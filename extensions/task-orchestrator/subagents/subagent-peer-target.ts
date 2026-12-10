// subagent-peer-target.ts — route the `subagent` tool's control channel
// at a live peer session (#221).
//
// Seam: decision plus one injected delivery. The caller hands in the
// participants it knows — the live peer sessions and this session's own
// subagent tasks — and learns one of four answers:
//   - "session":  the target names a live peer session; the caller may
//                 deliver it through the bridge.
//   - "subagent": the target names one of this session's runs; the caller
//                 keeps its own task path.
//   - "unknown":  nothing matches; the caller refuses and names the
//                 valid target forms.
//   - "unlisted": the target names a run, but this session's task list
//                 could not be read right now.
//
// The grammar is not here: it is the shared resolver from #218
// (peer/target-resolver.ts), so the control channel and `peer send`
// cannot drift apart again.
//
// One rule decides the order: an exact session name wins over a task
// reference, because a session that happens to be called "scout" or "42"
// is a real participant the user meant. The `pueue:` prefix keeps its
// task meaning: it names a run, never a session.

import { couldBeRunStem, isRunReference, resolveTarget, type ParticipantSet, type SessionParticipant } from "../peer/target-resolver.ts";
import { TARGET_FORMS } from "../peer/refusal-text.ts";
import { taskMetadata } from "../model/task-label.ts";
import type { PueueTask } from "../model/task-state.ts";

/** How a control-channel target resolves. */
export type PeerControlRoute =
	| { kind: "session"; session: SessionParticipant }
	| { kind: "subagent"; taskId: number }
	| { kind: "unknown"; reason: string; candidates: PeerControlCandidate[] }
	| { kind: "unlisted"; reason: string };

/** A participant a target could have meant. */
export type PeerControlCandidate =
	| { kind: "session"; name: string; ref: string }
	| { kind: "subagent"; taskId: number; agentName?: string };

/**
 * Resolve a target against the live peer sessions alone.
 *
 * This is the first pass the control channel makes, and it is
 * deliberately free of any task lookup: a peer session must stay
 * reachable when Pueue is missing or slow, and an exact session name
 * must win over a task reference that happens to share its stem.
 *
 * A `pueue:`-prefixed target never matches a session: that prefix names
 * a run.
 *
 * Only the exact session forms match here. An instance-id prefix is not
 * one of them: it is resolved by the full pass, where a numeric task id
 * outranks it, so a control-channel target such as `12345678` is not
 * answered by a session before the task list is consulted.
 */
export function resolvePeerSessionTarget(
	target: string,
	sessions: readonly SessionParticipant[],
): SessionParticipant | null {
	const wanted = target.trim().replace(/^@/, "");
	if (/^pueue:/i.test(wanted)) return null;
	const resolved = resolveTarget(wanted, { sessions: [...sessions] }, { sessionForms: "exact" });
	return resolved.kind === "session" ? resolved.session : null;
}

/** The participants one target is resolved against. */
export type PeerControlParticipants = {
	tasks: readonly PueueTask[];
	sessions: readonly SessionParticipant[];
	/** True when this session's task list could not be read, so a task
	 * reference cannot be ruled in or out. */
	tasksUnavailable?: boolean;
	/** Agent names from the registry, used to recognise an agent-name stem
	 * while the task list is unavailable. */
	agentNames?: readonly string[];
};

/**
 * Resolve one control-channel target against both kinds of participant.
 *
 * A task reference that cannot be checked because the task list is
 * unavailable resolves as "unlisted" rather than "unknown": the target
 * may well name one of this session's runs, so the caller must not tell
 * the user it does not exist.
 */
export function routePeerControlTarget(target: string, participants: PeerControlParticipants): PeerControlRoute {
	const tasks = participants.tasks;
	const sessions = participants.sessions;
	// A session match comes first and needs no task list: an exact session
	// name wins over a task reference that shares its stem, and a peer
	// stays reachable when Pueue is missing.
	const session = resolvePeerSessionTarget(target, sessions);
	if (session) return { kind: "session", session };
	const subagents = tasks.map((task) => {
		const agentName = taskMetadata(task).subagentAgent;
		return { taskId: task.id, ...(agentName ? { agentName } : {}) };
	});
	const participantSet: ParticipantSet = { sessions: [...sessions], subagents };
	const resolved = resolveTarget(target, participantSet);
	if (resolved.kind === "session") return { kind: "session", session: resolved.session };
	if (resolved.kind === "subagent") return { kind: "subagent", taskId: resolved.subagent.taskId };
	if (
		participants.tasksUnavailable &&
		(isRunReference(target) || couldBeRunStem(target, participants.agentNames ?? []))
	) {
		return {
			kind: "unlisted",
			reason:
				`Cannot list this session's subagents right now, so "${target.trim().replace(/^@/, "")}" ` +
				"cannot be resolved to a task. A live peer session can still be addressed by name.",
		};
	}
	return { kind: "unknown", reason: resolved.reason, candidates: resolved.candidates };
}

function candidateText(candidate: PeerControlCandidate): string {
	if (candidate.kind === "session") return `${candidate.name} [${candidate.ref}]`;
	return candidate.agentName
		? `pueue:${candidate.taskId} (${candidate.agentName})`
		: `pueue:${candidate.taskId}`;
}

/**
 * The refusal text for a target that resolved to nothing.
 *
 * An unknown target with candidates is ambiguous, so it lists them; one
 * without candidates simply does not exist. Both name the valid forms.
 */
export function peerControlRefusal(target: string, route: PeerControlRoute): string {
	const wanted = target.trim().replace(/^@/, "");
	if (route.kind === "unlisted") return `${route.reason} ${TARGET_FORMS}`;
	if (route.kind !== "unknown") return `Unknown target "${wanted}". ${TARGET_FORMS}`;
	const candidates = route.candidates.map(candidateText);
	if (candidates.length > 0) {
		return `Ambiguous target "${wanted}": ${candidates.join(", ")}. ${TARGET_FORMS}`;
	}
	// The resolver's miss reason already carries the git-object note and the
	// live-peer list (the hex-shape hole #223 closed), so the control channel
	// must keep it instead of flattening it to "unknown target". The accepted
	// forms are appended only when the reason does not already end with them.
	return route.reason.includes(TARGET_FORMS) ? route.reason : `${route.reason} ${TARGET_FORMS}`;
}

/** What the bridge can do for a peer session. */
export type PeerControlBridge = {
	/** The live peer sessions, read at call time. */
	sessions: () => readonly SessionParticipant[];
	/** Deliver one message to a peer session. */
	send: (target: string, message: string, sessionId: string | undefined) => Promise<PeerControlSendResult>;
};

/** The outcome of one delivery. */
export type PeerControlSendResult = {
	text: string;
	details?: Record<string, unknown>;
	isError?: boolean;
};

/** The control ops the channel understands. */
export type PeerControlOp = "read" | "steer" | "followup" | "close";

/** What the caller should do with a target. */
export type PeerControlDelivery =
	| { kind: "sent"; text: string; details?: Record<string, unknown>; isError?: boolean }
	| { kind: "refused"; text: string }
	| { kind: "subagent"; taskId: number }
	| { kind: "unknown"; text: string };

/**
 * Decide what to do with one control-channel target, and deliver it when
 * it names a peer session.
 *
 * The caller keeps its own task path for a subagent target, and refuses
 * an unknown target itself so it can phrase the refusal in its own words.
 */
export async function deliverPeerControlMessage(params: {
	target: string;
	op: PeerControlOp;
	message?: string;
	participants: PeerControlParticipants;
	sessionId: string | undefined;
	bridge?: PeerControlBridge;
}): Promise<PeerControlDelivery> {
	const route = routePeerControlTarget(params.target, params.participants);
	if (route.kind === "subagent") return { kind: "subagent", taskId: route.taskId };
	if (route.kind === "unknown" || route.kind === "unlisted") {
		return { kind: "unknown", text: peerControlRefusal(params.target, route) };
	}
	const { bridge } = params;
	if (!bridge) return { kind: "unknown", text: peerControlRefusal(params.target, route) };
	if (params.op === "read" || params.op === "close") {
		return {
			kind: "refused",
			text:
				`Peer session ${route.session.name} has no control inbox, so op=${params.op} does not apply to it. ` +
				"Use op=steer or op=followup to send it a message, or the peer tool (action=inbox) to inspect delivery.",
		};
	}
	const sent = await bridge.send(route.session.instanceId, params.message ?? "", params.sessionId);
	return {
		kind: "sent",
		text: sent.text,
		...(sent.details ? { details: sent.details } : {}),
		...(sent.isError ? { isError: true } : {}),
	};
}
