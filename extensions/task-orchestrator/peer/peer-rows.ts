import type { PueueState, PueueTask } from "../model/task-state.ts";
import { taskSessionIdOf } from "../model/task-state.ts";
import { peerActivityAnnotations, managedPeerTasks } from "./activity.ts";
import { cleanLine, type PublicPeer } from "./protocol.ts";
import { renderedIntent, type DisplayIntent } from "./intent-render.ts";
import { compareRelevance, peerRelevance } from "./relevance.ts";

/**
 * Peer rows for the /tasks overlay, assembled from the peer registry and
 * the Pueue snapshot.
 *
 * This module is the seam between the two: `peer/service.ts` owns who is
 * live, `peer/activity.ts` owns the counts-only activity labels, and the UI
 * only ever sees the flat `PeerRow` shape below. Nothing here polls — the
 * caller supplies the snapshot on its own poll tick.
 */
export interface PeerRow {
	/** Registry id — matches `taskSessionIdOf(task)` for this peer's tasks. */
	id: string;
	/** Daemon instance id — matches `messageKeyFor` inbound records and
	 * notify rows for this peer. */
	instanceId: string;
	/** Session name, already cleaned by the peer registry. */
	name: string;
	/** Short peer reference, e.g. `01a22c43`. */
	ref: string;
	/** Last phase the peer reported: idle or busy. */
	status: "idle" | "busy";
	/** When the peer's session started (ms). Rows sort by relevance first
	 * and by this second, so an existing peer does not move when another
	 * peer sends a message - only a new peer, or a peer whose intent
	 * changed, changes the order. */
	startedAt: number;
	/** Working directory, cleaned for single-line display. */
	cwd: string;
	/** Counts-only activity suffix, e.g. `running:2,paused:1`; absent when the
	 * peer runs no managed tasks. Never labels, commands or previews. */
	activity?: string;
	/** What the peer says it is working on: a short label and the paths it
	 * touched (ADR-0017). Absent when the peer published no intent. */
	intent?: DisplayIntent;
}

/**
 * Load rows for the overlay: resolve the Pueue snapshot, then map. A
 * failed snapshot still yields rows without activity rather than an
 * empty section.
 *
 * `cwd` is MY working directory and `selfPaths` are the files I am
 * working on, used to order the peers by relevance. Both are optional:
 * without them there is nothing to compare against, so the rows keep the
 * order they were built in.
 */
export async function loadPeerRows(
	peers: readonly PublicPeer[],
	snapshot: () => Promise<PueueState>,
	cwd?: string,
	selfPaths?: readonly string[],
): Promise<PeerState> {
	if (peers.length === 0) return { rows: [] };
	let state: PueueState | undefined;
	try {
		state = await snapshot();
	} catch {
		/* daemon hiccup: render names/status/cwd, skip activity */
	}
	return { rows: buildPeerRows(peers, state, cwd, selfPaths), snapshot: state };
}

/** Rows plus the snapshot they were built from, so the overlay can answer
 * per-peer questions (active tasks) without a second daemon probe. */
export interface PeerState {
	rows: PeerRow[];
	snapshot?: PueueState;
}

/** Managed tasks this peer's session owns, from the cached snapshot. */
export function peerTasks(peer: PeerRow, snapshot: PueueState | undefined): PueueTask[] {
	const tasks = snapshot?.tasks ? Object.values(snapshot.tasks) : [];
	return managedPeerTasks(tasks).filter((task) => taskSessionIdOf(task) === peer.id);
}

/**
 * Map live peers plus the latest Pueue snapshot to overlay rows.
 *
 * `snapshot` may be `undefined` when the Pueue probe failed — the section
 * still renders names, refs, status and cwd, just without activity. This
 * keeps a daemon hiccup from hiding the whole section.
 *
 * `cwd` is my working directory and `selfPaths` are the files I am
 * working on. When they are given, the rows are ordered by relevance: a
 * peer touching one of my files comes first, then a peer inside my
 * directory. Without a `cwd` the rows keep the `startedAt` order.
 */
export function buildPeerRows(
	peers: readonly PublicPeer[],
	snapshot: PueueState | undefined,
	cwd?: string,
	selfPaths?: readonly string[],
): PeerRow[] {
	if (peers.length === 0) return [];
	const tasks = snapshot ? managedPeerTasks(Object.values(snapshot.tasks ?? {})) : undefined;
	const activity = tasks ? peerActivityAnnotations(peers, tasks) : new Map<string, string>();
	// Newest session first, ties by ref. `startedAt` never changes for a live
	// peer, so the order is stable across polls; `updatedAt` (used by the
	// registry listing) would reshuffle rows every time a peer sends.
	const ordered = [...peers].sort((a, b) => b.startedAt - a.startedAt || a.ref.localeCompare(b.ref));
	const rows = ordered.map((peer) => {
		const annotation = activity.get(peer.instanceId)?.trim();
		const intent = renderedIntent(peer.intent);
		return {
			id: peer.id,
			instanceId: peer.instanceId,
			name: peer.name,
			ref: peer.ref,
			status: peer.status,
			startedAt: peer.startedAt,
			cwd: cleanLine(peer.cwd),
			...(annotation ? { activity: annotation } : {}),
			...(intent ? { intent } : {}),
		};
	});
	// Relevance reorders the rows so the peers touching my work come
	// first. It is a STABLE sort over the order above, and its comparator
	// returns 0 for equal relevance, so peers of equal relevance keep the
	// `startedAt` order and the overlay does not reshuffle on every poll.
	//
	// It is a reorder, never a filter: every peer keeps its row. A peer I
	// cannot see is a peer whose collision I cannot avoid.
	if (!cwd) return rows;
	return rows
		.map((row, index) => ({
			row,
			index,
			relevance: peerRelevance(row.intent, cwd, process.platform, selfPaths),
		}))
		.sort((a, b) => compareRelevance(a.relevance, b.relevance) || a.index - b.index)
		.map((entry) => entry.row);
}
