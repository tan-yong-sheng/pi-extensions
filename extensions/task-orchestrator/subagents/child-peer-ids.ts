// child-peer-ids.ts
//
// Maps this session's live subagent children to the peer identity each one
// published into its control inbox (#219), so both listings can show the
// other kind of participant: `peer peers` marks which peer row is which
// child, and the task listing shows each child's peer id (#222).

import { taskMetadata } from "../model/task-label.ts";
import { shortRef } from "../peer/display-identity.ts";
import type { PueueTask } from "../model/task-state.ts";
import { readRunIdentity, type RunIdentity } from "./run-identity.ts";

export type ChildPeerId = {
	/** Numeric Pueue id; `pueue:<id>` is the addressable task form. */
	readonly taskId: number;
	/** The subagent agent name from the task label. */
	readonly agentName: string;
	/** The peer name the child session registered under. */
	readonly peerName: string;
	/** Short peer ref: the first 8 chars of the instance id. */
	readonly peerRef: string;
	/** Full peer instance id — matches PublicPeer.instanceId. */
	readonly instanceId: string;
};

/** Collect the peer identity of each live subagent child, keyed by
 * numeric task id.
 *
 * `liveInstanceIds` is the set of instance ids currently registered as
 * peers: a child whose peer session already ended is not live and is
 * skipped, so callers pass the peer listing's ids. A child whose identity
 * is not published yet — or whose file is malformed — is skipped too; the
 * listings show it without a peer id rather than dropping the row
 * (issue #222 AC5). */
export function collectChildPeerIds(options: {
	tasks: readonly PueueTask[];
	/** Control inbox dir for a task, or undefined when it has none. */
	inboxDirFor: (taskId: number) => string | undefined;
	liveInstanceIds: ReadonlySet<string>;
	readIdentity?: (inboxDir: string) => ReturnType<typeof readRunIdentity>;
}): Map<number, ChildPeerId> {
	const readIdentity = options.readIdentity ?? readRunIdentity;
	const children = new Map<number, ChildPeerId>();
	for (const task of options.tasks) {
		const agentName = taskMetadata(task).subagentAgent;
		if (!agentName) continue;
		const inboxDir = options.inboxDirFor(task.id);
		if (!inboxDir) continue;
		const result = readIdentity(inboxDir);
		if (!result.ok) continue;
		const identity: RunIdentity = result.identity;
		if (!options.liveInstanceIds.has(identity.instanceId)) continue;
		children.set(task.id, {
			taskId: task.id,
			agentName,
			peerName: identity.name,
			peerRef: shortRef(identity.instanceId),
			instanceId: identity.instanceId,
		});
	}
	return children;
}
