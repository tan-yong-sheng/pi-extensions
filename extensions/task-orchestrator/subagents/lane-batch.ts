// lane-batch.ts
//
// Batching for the child-side control lanes (steer / follow-up).
//
// A drain pass can find several pending requests at once: the parent
// steers three corrections in a row, or queues two follow-ups before the
// child reaches its next turn. Delivering one request per session call
// meant one interruption per request — three corrections arrived as three
// separate user messages and cost three model rounds.
//
// This module decides which requests share one delivery. The rules are
// deliberately narrow, because a lane's contract is about ORDER and
// EXACTLY-ONCE, not about grouping:
//
//   - A single request is delivered VERBATIM. Nothing wraps it, so the
//     existing per-request behaviour (skill-command expansion, extension
//     command refusal, the exact text the model sees) is unchanged.
//   - A request whose text starts with "/" is never grouped: pi expands a
//     leading "/" as a skill command only when it heads the whole
//     message, and refuses a leading extension command. Inside a batch
//     it would stay literal text — a silent change of meaning.
//   - A group is delivered as ONE composed message in (timestamp, id)
//     order, the same order the per-request path used.
//   - The group is bounded by entry count and by the UTF-8 byte size of
//     the composed message, so one delivery cannot exceed the per-message
//     bound the lane already guarantees.

import type { ControlRequest } from "./control-inbox.ts";

/** Max requests delivered in one session call. */
export const LANE_BATCH_MAX_ENTRIES = 8;

/** Max UTF-8 bytes of one composed delivery. A single request larger than
 * this is delivered alone (the bound groups requests; it never truncates
 * one). */
export const LANE_BATCH_MAX_BYTES = 64 * 1024;

/** One delivery: the requests it covers and the exact text to deliver. */
export type LaneBatch = {
	requests: ControlRequest[];
	/** The composed text. For a single request this IS the request's
	 * verbatim message. */
	message: string;
};

/** Wrap a group of requests into one message. The wrapper marks the group
 * and keeps each request's text intact and in order. */
export function composeLaneBatch(requests: readonly ControlRequest[]): string {
	if (requests.length === 0) return "";
	if (requests.length === 1) return requests[0]!.message;
	const body = requests
		.map((request, index) => `--- request ${index + 1} (id: ${request.id}) ---\n${request.message}`)
		.join("\n");
	return `<task-orchestrator-batch count="${requests.length}">\n${body}\n</task-orchestrator-batch>`;
}

/** A request is delivered alone when its text starts with "/" — see the
 * module header for why. */
function isStandalone(request: ControlRequest): boolean {
	return request.message.startsWith("/");
}

/** Group requests into deliveries. Order is preserved: the requests arrive
 * already ordered by (timestamp, id) and the batches keep that order. */
export function planLaneBatches(
	requests: readonly ControlRequest[],
	maxEntries: number = LANE_BATCH_MAX_ENTRIES,
	maxBytes: number = LANE_BATCH_MAX_BYTES,
): LaneBatch[] {
	const batches: LaneBatch[] = [];
	let current: ControlRequest[] = [];
	const flush = () => {
		if (current.length === 0) return;
		batches.push({ requests: current, message: composeLaneBatch(current) });
		current = [];
	};
	for (const request of requests) {
		if (isStandalone(request)) {
			flush();
			batches.push({ requests: [request], message: request.message });
			continue;
		}
		const candidate = [...current, request];
		const composed = composeLaneBatch(candidate);
		if (current.length > 0 && (candidate.length > maxEntries || Buffer.byteLength(composed, "utf8") > maxBytes)) {
			flush();
		}
		current.push(request);
	}
	flush();
	return batches;
}
