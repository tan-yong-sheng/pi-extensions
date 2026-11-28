// subagent-peer-target.ts — route a `subagent id=` control target that is
// not one of this session's subagent tasks (#221).
//
// Seam: pure decision plus one injected delivery. The `subagent` tool's
// control channel (`id=`) used to know only Pueue task ids, so a live peer
// session was unreachable from it. This module asks the shared resolver
// (peer/target-resolver.ts, #218) about the same target and returns one of:
//   - "session": deliver the message through the peer socket, exactly like
//     `peer send` does — the target session cannot tell the two apart;
//   - "subagent": the target IS a subagent but the caller's own task lookup
//     missed it, so the caller keeps its existing "unknown task id" answer;
//   - "unknown": refuse, naming the valid target forms and any candidates.
// Nothing here reads files, opens sockets, or calls Pueue.

import {
	resolveTarget,
	type ParticipantSet,
	type SessionParticipant,
	type TargetCandidate,
} from "../peer/target-resolver.ts";
import { taskMetadata } from "../model/task-label.ts";
import type { PueueTask } from "../model/task-state.ts";

/** What the control channel should do with a target that is not a task id. */
export type PeerControlRoute =
	| { kind: "session"; session: SessionParticipant }
	| { kind: "subagent" }
	| { kind: "unknown"; reason: string; candidates: TargetCandidate[] };

/** Every target form the control channel accepts, named once so every
 * refusal teaches the same grammar. */
export const CONTROL_TARGET_FORMS =
	"Valid targets: pueue:<id> or an agent-name stem of one of this session's subagents, " +
	"or a live peer session name, full session uuid, name [ref], instance id, or instance-id prefix.";

/**
 * Route a control-channel target that `resolveInboxTargetId` rejected.
 *
 * The session's own tasks are included as subagent candidates so an
 * ambiguous agent-name stem reports both kinds of candidate instead of
 * silently picking one.
 */
export function routePeerControlTarget(
	target: string,
	tasks: readonly PueueTask[],
	sessions: readonly SessionParticipant[],
): PeerControlRoute {
	const participants: ParticipantSet = {
		sessions: [...sessions],
		subagents: tasks.map((task) => ({
			taskId: task.id,
			agentName: taskMetadata(task).subagentAgent,
		})),
	};
	const resolved = resolveTarget(target, participants);
	if (resolved.kind === "session") return { kind: "session", session: resolved.session };
	if (resolved.kind === "subagent") return { kind: "subagent" };
	return { kind: "unknown", reason: resolved.reason, candidates: resolved.candidates };
}

function candidateText(candidate: TargetCandidate): string {
	if (candidate.kind === "session") return `${candidate.name} [${candidate.ref}]`;
	return `pueue:${candidate.taskId}${candidate.agentName ? ` (${candidate.agentName})` : ""}`;
}

/** The refusal shown when no participant matches, with the candidate list
 * when the target was merely ambiguous. */
export function peerControlRefusal(target: string, route: { reason: string; candidates: TargetCandidate[] }): string {
	const wanted = target.trim().replace(/^@/, "");
	if (route.candidates.length > 0) {
		return `Ambiguous target "${wanted}": ${route.candidates.map(candidateText).join(", ")}. ${CONTROL_TARGET_FORMS}`;
	}
	return `Unknown target "${wanted}". ${CONTROL_TARGET_FORMS}`;
}

/** The peer side of the bridge: who is live, and how to hand a session a
 * message. index.ts owns the peer service, so it injects both lazily —
 * registerSubagent runs before session_start creates the service. */
export type PeerControlBridge = {
	sessions(): readonly SessionParticipant[];
	send(target: string, message: string, sessionId: string | undefined): Promise<PeerControlSendResult>;
};

export type PeerControlSendResult = {
	text: string;
	details?: Record<string, unknown>;
	isError?: boolean;
};

export type PeerControlOp = "read" | "steer" | "followup" | "close";

export type PeerControlDelivery =
	| { handled: true; text: string; details?: Record<string, unknown>; isError: boolean }
	| { handled: false };

/**
 * Try to deliver a control-channel message to a peer session. Returns
 * handled:false when the target is not a peer session, so the caller keeps
 * its own subagent error path; handled:true covers session delivery, the
 * read/close refusal, and the unknown-target refusal.
 */
export async function deliverPeerControlMessage(options: {
	target: string;
	op: PeerControlOp;
	message?: string;
	tasks: readonly PueueTask[];
	sessionId: string | undefined;
	bridge: PeerControlBridge | undefined;
}): Promise<PeerControlDelivery> {
	const { target, op, message, tasks, sessionId, bridge } = options;
	if (!bridge) return { handled: false };
	const route = routePeerControlTarget(target, tasks, bridge.sessions());
	if (route.kind === "subagent") return { handled: false };
	if (route.kind === "unknown") {
		return { handled: true, text: peerControlRefusal(target, route), isError: true };
	}
	// A peer session has no control inbox: read/close have nothing to act on,
	// and steer/followup both mean "hand it this message".
	if (op === "read" || op === "close") {
		return {
			handled: true,
			text: `Peer session ${route.session.name} has no control inbox, so op=${op} does not apply. Use op=steer or op=followup to send it a message, or the peer tool (action=inbox) to inspect delivery.`,
			isError: true,
		};
	}
	const sent = await bridge.send(route.session.instanceId, message ?? "", sessionId);
	return { handled: true, text: sent.text, details: sent.details, isError: sent.isError ?? false };
}
