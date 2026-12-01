// peer/inbound-batch.ts
//
// Burst coalescing for inbound peer messages.
//
// A peer's outbox flush, or several peers answering at once, delivers
// several frames within milliseconds of each other. Delivering each frame
// as its own custom message cost one transcript entry and one model round
// per frame, and repeated the authority block once per frame.
//
// This module decides which frames share one delivery. The rules mirror
// `subagents/lane-batch.ts` and are deliberately narrow:
//
//   - A single frame is delivered VERBATIM (`peerMessageCustom`), so the
//     common case is byte-identical to the per-message path.
//   - A group is delivered as ONE composed message in arrival order,
//     bounded by entry count and by the UTF-8 byte size of the composed
//     text. A frame larger than the byte bound is delivered alone: the
//     bound groups frames, it never truncates one.
//   - A frame whose id is already queued in the same window is delivered
//     alone. That is a duplicate submission (sender retry), and it must
//     keep its own send, its own receipt and its own ledger record.
//   - No leading-"/" rule: peer text is always wrapped in the
//     `Message from another Pi session ...` header, so it never heads the
//     delivered message and pi never expands it as a command.
//
// Reconciliation is unaffected: every frame keeps its own ledger record,
// and a composed delivery carries the ids of all its frames in `details`,
// so the transcript scan confirms every one of them.

/** Max frames delivered in one session call. */
export const PEER_BATCH_MAX_ENTRIES = 8;

/** Max UTF-8 bytes of one composed delivery. A single frame larger than
 * this is delivered alone (the bound groups frames; it never truncates
 * one). */
export const PEER_BATCH_MAX_BYTES = 64 * 1024;

/** How long the receiver holds a frame to collect a burst. A peer waits
 * for the receipt while a frame is held, so this stays short. */
export const PEER_BATCH_WINDOW_MS = 50;

/** The parts of an inbound frame the message shape reads. Structural
 * subset of `peer/protocol.ts` IncomingDetails. */
export interface PeerBatchItem {
	from: { name: string; id: string; ref: string };
	text: string;
	summary: string;
	messageId: string;
	sentAt: number;
}

export interface InboundCustomMessage {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
}

/** Details of a single peer frame, as carried in a batched delivery. */
export interface PeerBatchMessageDetails {
	from: { name: string; id: string; ref: string };
	text: string;
	summary: string;
	messageId: string;
	sentAt: number;
}

/** The custom message one peer frame becomes, shared by the verbatim
 * single path and by the batch wrapper. */
export function peerMessageCustom(details: PeerBatchItem, authority: string): InboundCustomMessage {
	const from = details.from;
	return {
		customType: "peer-message",
		content: `Message from another Pi session "${from.name}" (${from.id}, runtime ${from.ref}):\n${details.text}\n\n${authority}`,
		display: true,
		details: {
			from,
			text: details.text,
			summary: details.summary,
			messageId: details.messageId,
			sentAt: details.sentAt,
		},
	};
}

/** One delivery: the frames it covers and the message to send. */
export type PeerBatch<T extends PeerBatchItem = PeerBatchItem> = {
	items: T[];
	message: InboundCustomMessage;
};

/** Framing markers a peer could forge inside its own text to
 * impersonate another frame or close the batch early. Escaped, not
 * removed, so the text stays readable; the batch wrapper is ours, so
 * anything matching it inside a frame is a forgery attempt. */
function neutralizeFraming(text: string): string {
	return text
		.replaceAll("</peer-message-batch>", "<\\/peer-message-batch>")
		.replaceAll("<peer-message-batch", "<\\/peer-message-batch")
		.replaceAll("--- message ", "\\--- message ");
}

/** Frame bodies in a batch are indented and have the batch's own
 * tags escaped, so no line of peer text can start a frame header or
 * close the wrapper: every real header sits at column 0 and every body
 * line is indented. */
function frameBody(text: string): string {
	return text
		.replaceAll("</peer-message-batch>", "<\\/peer-message-batch>")
		.replaceAll("<peer-message-batch", "<\\/peer-message-batch")
		.split(/\r\n|\r|\n/)
		.map((line) => (line === "" ? line : `  ${line}`))
		.join("\n");
}

/** One-line-safe form of an untrusted header field: no newlines, no
 * framing markers. */
function headerField(text: string): string {
	return neutralizeFraming(text).replace(/[\r\n]+/g, " ");
}

/** Wrap a group of frames into one message. The wrapper marks the group
 * and keeps each frame's text intact and in order. A single frame is
 * delivered verbatim. */
export function composePeerBatch(
	items: readonly PeerBatchItem[],
	authority: string,
): InboundCustomMessage {
	if (items.length === 1) return peerMessageCustom(items[0]!, authority);
	const body = items
		.map((item, index) => {
			const from = item.from;
			const name = headerField(from.name);
			const id = headerField(from.id);
			const ref = headerField(from.ref);
			const messageId = headerField(item.messageId);
			const text = frameBody(item.text);
			return `--- message ${index + 1} from "${name}" (${id}, runtime ${ref}), id ${messageId} ---\n${text}`;
		})
		.join("\n");
	return {
		customType: "peer-message",
		content: `<peer-message-batch count="${items.length}">\n${body}\n</peer-message-batch>\n\n${authority}`,
		display: true,
		details: {
			batch: true,
			messageIds: items.map((item) => item.messageId),
			messages: items.map((item) => ({
				from: item.from,
				text: item.text,
				summary: item.summary,
				messageId: item.messageId,
				sentAt: item.sentAt,
			})),
		} satisfies { batch: true; messageIds: string[]; messages: PeerBatchMessageDetails[] },
	};
}

/** Group frames into deliveries. Order is preserved: the frames arrive in
 * arrival order and every batch keeps that order. */
export function planPeerBatches<T extends PeerBatchItem>(
	items: readonly T[],
	authority: string,
	maxEntries: number = PEER_BATCH_MAX_ENTRIES,
	maxBytes: number = PEER_BATCH_MAX_BYTES,
): PeerBatch<T>[] {
	const batches: PeerBatch<T>[] = [];
	let current: T[] = [];
	const flush = () => {
		if (current.length === 0) return;
		batches.push({ items: current, message: composePeerBatch(current, authority) });
		current = [];
	};
	const seen = new Set<string>();
	for (const item of items) {
		// A repeated id is a sender retry: it keeps its own send so its
		// receipt and record stay independent of the first copy's.
		if (seen.has(item.messageId)) {
			flush();
			batches.push({ items: [item], message: peerMessageCustom(item, authority) });
			continue;
		}
		const candidate = [...current, item];
		const composed = composePeerBatch(candidate, authority);
		if (current.length > 0 && (candidate.length > maxEntries || Buffer.byteLength(composed.content, "utf8") > maxBytes)) {
			flush();
		}
		seen.add(item.messageId);
		current.push(item);
	}
	flush();
	return batches;
}
