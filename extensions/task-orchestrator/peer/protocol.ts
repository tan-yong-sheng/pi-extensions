// protocol.ts
//
// Wire protocol for same-machine peer messaging, ported from
// npm:pi-cross-session@2.4.0 (MIT, gcoder1991/pi-cross-session) so
// task-orchestrator owns the mechanism instead of delegating to an
// upstream tool.
//
// Seam: frame shapes, limits and validators. No sockets, no files, no SDK.
// Callers learn only whether a frame is well formed; transport and inbox
// live elsewhere.
//
// Wire compatibility is deliberate: the frame layout, capability strings
// and error codes match the upstream package byte for byte, so a session
// still running upstream and a session running this port can talk to each
// other during a rolling upgrade. Do not rename a code or a capability.

import { createHash, timingSafeEqual } from "node:crypto";
import { stripTerminalSequences } from "../../lib/output-limits.ts";

export const WIRE_VERSION = 2;
/** Versions this build accepts on hello/message/response. v1 stays
 * accepted for one release so a rolling upgrade keeps working; notify
 * frames require v2 (ADR-0009). */
export const SUPPORTED_VERSIONS = [1, 2] as const;
export type WireVersion = (typeof SUPPORTED_VERSIONS)[number];
export const REGISTRATION_VERSION = 2;
/** Protocol number written into this session's registration. It stays 1
 * for the whole v2 release: the previous release only reads registrations
 * whose protocol is exactly 1, and it must keep discovering this session
 * during a rolling upgrade. Wire-version acceptance is advertised by the
 * optional `notify` field instead (ADR-0009). Do not "fix" this back to
 * WIRE_VERSION. */
export const REGISTRATION_PROTOCOL = 1;
/** Capability token from the upstream package. Kept verbatim (it is not a
 * readable name) because peers compare it exactly. */
export const CAPABILITY = "cancel-safe-queue-v1";

export const MAX_FRAME_BYTES = 1_048_576;
export const MAX_MESSAGE_CHARS = 1_000_000;
export const MAX_REGISTRATION_BYTES = 64 * 1024;
export const MAX_PENDING = 50;
/** Rows one sender may hold in the pending queue. The queue is shared, so a
 * single sender that fills every slot would starve the other peers for the
 * length of the receiver's turn. */
export const MAX_PENDING_PER_SENDER = 5;
/** Total bytes one pending queue may hold. The queue is rewritten whole on
 * every arrival, so an unbounded queue means an unbounded synchronous write
 * per message. */
export const MAX_PENDING_BYTES = 4 * 1024 * 1024;
export const TOTAL_BUDGET = 256;
export const QUEUE_TTL_MS = 30_000;

/** How long a row held by a latched receiver survives. A latched receiver
 * is holding mail it cannot inject yet (an observed cancellation means the
 * steering queue may be gone); that mail must not die with the 30s queue
 * TTL, because the receiver may come back minutes or hours later. */
export const LATCH_HOLD_TTL_MS = 24 * 60 * 60_000;

/** How long a row queued behind a busy receiver survives. The receiver is
 * mid-turn: the turn may run for a long time, and the sender already got a
 * "queued" receipt for the row, so it must not die with the 30s queue TTL. */
export const BUSY_HOLD_TTL_MS = 60 * 60_000;

export const MAX_TRACKED_SENDERS = 256;
export const MAX_SEEN_MESSAGES = 512;
/** Rows the inbox read returns at most, whatever the caller asks for. */
export const MAX_SEEN_INBOX_ROWS = 50;
export const RATE_CAPACITY = 30;
export const RATE_REFILL_PER_SECOND = 0.5;
export const DEDUP_WINDOW_MS = 30_000;
export const SEND_TIMEOUT_MS = 5_000;
export const FIRST_LINE_TIMEOUT_MS = 30_000;
export const HEARTBEAT_MS = 30_000;

/** Longest one-line status a notify frame may carry (ADR-0011). */
export const NOTIFY_STATUS_MAX_CHARS = 200;

/** Longest summary a message may carry, in Unicode code points. The schema,
 * `messageSummary`, the wire validator and the persisted-row read all use
 * this one value, so their cap cannot drift. */
export const MAX_SUMMARY_CODE_POINTS = 200;
/** Largest timestamp a Date can hold: anything past it throws in
 * toISOString() and would take the peer listing down. */
export const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

export function validTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMESTAMP_MS;
}

export type PeerStatus = "idle" | "busy";
export type InboundMode = "accept" | "refuse";

/** One registration file per live runtime. `token` is the shared secret the
 * receiver checks on every connection; it never leaves the peers directory
 * except over a 0600 socket to a process with the same uid. */
export type Peer = {
	version: typeof REGISTRATION_VERSION;
	protocol: WireVersion;
	id: string;
	instanceId: string;
	name: string;
	cwd: string;
	pid: number;
	startedAt: number;
	updatedAt: number;
	status: PeerStatus;
	inbound: InboundMode;
	/** This build accepts a v2 notify frame. Optional so a registration
	 * written by the previous release still reads as valid: the field's
	 * absence means "do not notify me", not "corrupt registration". */
	notify?: boolean;
	/** What this peer is working on, when it published an intent
	 * (ADR-0017). Optional, like `notify`: its absence means "no
	 * intent", not "corrupt registration". */
	intent?: PeerIntent;
	socketPath: string;
	token: string;
};

export type GitContext = { worktree: string; branch: string | null; head: string };
export type PublicPeer = Omit<Peer, "token"> & { ref: string; git?: GitContext | null };

/** What a peer says it is working on right now: a short label, the paths
 * it touched, and when the label was taken (ADR-0017).
 *
 * A label and a path are the only things that cross: never a command, an
 * environment value, or a prompt body (ADR-0017). Optional, so a
 * registration written by a build without it still reads as valid. */
export type PeerIntent = {
	/** One short line describing the current work. */
	label: string;
	/** Paths the peer touched in the current turn, absolute. */
	paths?: string[];
	/** When the label was taken (ms). */
	at: number;
};

export type HelloFrame = {
	v: WireVersion;
	type: "hello";
	requestId: string;
	token: string;
	target: { id: string; instanceId: string };
	capabilities?: string[];
	from?: { id: string; instanceId: string; token: string };
};

export type MessageFrame = {
	v: WireVersion;
	type: "message";
	requestId: string;
	messageId: string;
	text: string;
	summary: string;
	sentAt: number;
};

export type ResponseFrame = {
	v: WireVersion;
	type: "response";
	requestId: string;
	ok: boolean;
	status: string;
	error?: string;
	capabilities?: string[];
	code?: string;
	state?: string;
	retryable?: boolean;
	next?: string;
	peer?: { id: string; instanceId: string; pid: number };
};

/** One-shot presence push (ADR-0009): a peer announces an idle/busy
 * transition on its own connection. v2-only; v1 peers never see it. */
export type NotifyFrame = {
	v: 2;
	type: "notify";
	requestId: string;
	kind: "idle" | "busy";
	at: number;
	/** One-line status of the turn that just settled (ADR-0011). Optional so a
	 * v2 peer that predates it keeps validating the frame. */
	status?: string;
};

export type IncomingDetails = {
	from: PublicPeer;
	text: string;
	summary: string;
	messageId: string;
	sentAt: number;
};

export type SenderState = { tokens: number; updatedAt: number };

/** Admission is two-phase: `commit` records the message as seen, `rollback`
 * settles without recording it. A receiver that never submits must still
 * commit, otherwise a duplicate replay slips through. */
export type Admission =
	| { admitted: false; reason: "duplicate" | "rate_limited" }
	| {
			admitted: true;
			commit: () => void;
			rollback: () => void;
			/** Undo the dedup record that `commit` wrote. A receiver that
			 * refuses a message for a reason the sender retries on (a full
			 * queue) must not leave the messageId in the dedup window: the
			 * sender's durable retry would then be refused as a duplicate
			 * and the message would be lost instead of retried. The rate
			 * token stays spent; `rollback` is the only refund path. Call it
			 * after `commit`, never instead of it: the order is commit,
			 * then deliver, then release on a retryable refusal. */
			release?: () => void;
	  };

/** Receipt-unknown codes mean the caller cannot tell whether the receiver
 * took the message; they are never retried automatically. */
const RECEIPT_UNKNOWN = new Set([
	"timeout",
	"connection_closed",
	"cancelled",
	"transport_error",
	"invalid_response",
	"invalid_receipt",
]);

const RETRYABLE = new Set(["busy", "queue_full", "rate_limited", "timeout", "connection_closed", "cancelled", "transport_error"]);

/** The receipt statuses a sender retries on. This is the one list: the
 * receiver marks the response retryable from it, decides whether the
 * dedup record must be released from it, and the durable outbox keeps the
 * row for exactly these codes. Adding a status here without updating the
 * release rule is what dropped messages before, so the three uses share
 * this set instead of three hand-kept copies. */
export const RETRYABLE_RECEIPT_CODES = new Set(["busy", "queue_full", "rate_limited"]);

export class DeliveryError extends Error {
	readonly state: string;
	readonly retryable: boolean;
	readonly next: string;

	constructor(
		readonly code: string,
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "DeliveryError";
		this.state = RECEIPT_UNKNOWN.has(code) ? "receipt_unknown" : "refused";
		this.retryable = RETRYABLE.has(code);
		this.next = this.retryable
			? "Retry later; the receiver may recover"
			: "Do not retry blindly; the message is queued in the durable outbox and replays when the receiver returns";
	}

	/** The one-line diagnostic appended to a refused send. */
	describe(messageId: string, recipient: string) {
		return `${this.message}; messageId=${messageId}; recipient=${recipient}; state=${this.state}; retryable=${this.retryable}; next=${this.next}`;
	}
}

/** `String.prototype.isWellFormed` needs es2024; the tsconfig targets
 * es2022, so the lone-surrogate check is spelled out instead. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isWellFormedText(value: string) {
	return !LONE_SURROGATE.test(value);
}

export const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const validInstance = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);

export function codePointLength(value: string) {
	return Array.from(value).length;
}

/** Strip control and format characters from text that lands in a UI or a
 * log line, collapse whitespace, and clamp by code points (not UTF-16).
 *
 * Escape sequences are removed whole, not just their ESC byte: stripping
 * the byte alone leaves the parameters behind, so `\u001b[31mred\u001b[0m`
 * would read as `[31mred [0m` in the line the human is looking at. */
export function cleanLine(value: string, max = 200) {
	return Array.from(
		stripTerminalSequences(value).replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim(),
	)
		.slice(0, max)
		.join("");
}

export function cleanName(value?: string) {
	return cleanLine(value || "unnamed-session") || "unnamed-session";
}

export function messageSummary(text: string, requested?: string) {
	return cleanLine(requested || text.split(/\r?\n/, 1)[0] || "message", MAX_SUMMARY_CODE_POINTS) || "message";
}

export function short(value: string, length = 8) {
	return value.slice(0, length);
}

export function publicPeer(peer: Peer, git?: GitContext | null): PublicPeer {
	const { token: _token, ...rest } = peer;
	return { ...rest, ref: short(peer.instanceId), ...(git !== undefined && { git }) };
}

export function equalSecret(left: unknown, right: string) {
	if (typeof left !== "string" || !/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
	return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

/** Dedup identity of one inbound message. Two sessions may legitimately
 * reuse a messageId, so the sender's instance id is part of the key.
 * This is the single owner of the format: the link layer and the
 * admission policy must agree on it, or a retry is seen as new. */
export function messageKeyFor(instanceId: string, messageId: string): string {
	return `${instanceId}:${messageId}`;
}

/** Dedup identity of one inbound body: sender plus body hash, so a retry is
 * a duplicate and the same words from a different sender are not. */
export function textKeyFor(instanceId: string, text: string): string {
	const textHash = createHash("sha256").update(text).digest("hex");
	return `${instanceId}:${textHash}`;
}

export function encodeFrame(frame: object) {
	const line = `${JSON.stringify(frame)}\n`;
	if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
		throw new DeliveryError("message_too_large", `Serialized cross-session message exceeds ${MAX_FRAME_BYTES.toLocaleString("en-US")} bytes`);
	}
	return line;
}

/** Limit RAW bytes per frame (including LF), not decoded text or a whole
 * coalesced chunk. Deliver preceding frames before a later fault; `onLine`
 * returns false to stop reading. */
export function frameReader(onLine: (line: string) => boolean, onError: (code: string) => void) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	let bytes = 0;
	let stopped = false;
	return (chunk: Buffer) => {
		for (let offset = 0; offset < chunk.length && !stopped; ) {
			const newline = chunk.indexOf(10, offset);
			const end = newline < 0 ? chunk.length : newline + 1;
			const part = chunk.subarray(offset, end);
			bytes += part.length;
			if (bytes > MAX_FRAME_BYTES) {
				stopped = true;
				onError("message_too_large");
				return;
			}
			try {
				text += decoder.decode(part, { stream: true });
			} catch {
				stopped = true;
				onError("invalid_frame");
				return;
			}
			offset = end;
			if (newline >= 0) {
				const line = text.slice(0, -1);
				text = "";
				bytes = 0;
				stopped = !onLine(line);
			}
		}
	};
}

export function supportedVersion(value: unknown): value is WireVersion {
	return typeof value === "number" && (SUPPORTED_VERSIONS as readonly number[]).includes(value);
}

export function validCapabilities(value: unknown) {
	return value === undefined || (Array.isArray(value) && value.length <= 8 && value.every((item) => typeof item === "string" && item.length <= 64));
}

export function isResponse(value: unknown): value is ResponseFrame {
	if (!value || typeof value !== "object") return false;
	const frame = value as Partial<ResponseFrame>;
	return (
		supportedVersion(frame.v) &&
		frame.type === "response" &&
		validId(frame.requestId) &&
		typeof frame.ok === "boolean" &&
		typeof frame.status === "string" &&
		frame.status.length <= 64 &&
		validCapabilities(frame.capabilities) &&
		[frame.code, frame.state].every((item) => item === undefined || (typeof item === "string" && item.length <= 64)) &&
		(frame.next === undefined || (typeof frame.next === "string" && frame.next.length <= 2048)) &&
		(frame.error === undefined || (typeof frame.error === "string" && frame.error.length <= 4096)) &&
		(frame.retryable === undefined || typeof frame.retryable === "boolean")
	);
}

export function isHello(value: unknown): value is HelloFrame {
	if (!value || typeof value !== "object") return false;
	const frame = value as Partial<HelloFrame>;
	return (
		supportedVersion(frame.v) &&
		frame.type === "hello" &&
		validCapabilities(frame.capabilities) &&
		validId(frame.requestId) &&
		typeof frame.token === "string" &&
		!!frame.target &&
		typeof frame.target.id === "string" &&
		frame.target.id.length > 0 &&
		frame.target.id.length <= 512 &&
		typeof frame.target.instanceId === "string" &&
		validInstance(frame.target.instanceId) &&
		(frame.from === undefined ||
			(!!frame.from &&
				typeof frame.from.id === "string" &&
				frame.from.id.length > 0 &&
				frame.from.id.length <= 512 &&
				validInstance(frame.from.instanceId) &&
				typeof frame.from.token === "string"))
	);
}

export function isMessage(value: unknown): value is MessageFrame {
	if (!value || typeof value !== "object") return false;
	const frame = value as Partial<MessageFrame>;
	return (
		supportedVersion(frame.v) &&
		frame.type === "message" &&
		validId(frame.requestId) &&
		validId(frame.messageId) &&
		typeof frame.text === "string" &&
		isWellFormedText(frame.text) &&
		frame.text.length <= MAX_MESSAGE_CHARS &&
		typeof frame.summary === "string" &&
		isWellFormedText(frame.summary) &&
		!!frame.summary.trim() &&
		codePointLength(frame.summary) <= MAX_SUMMARY_CODE_POINTS &&
		typeof frame.sentAt === "number" &&
		Number.isSafeInteger(frame.sentAt)
	);
}

export function isNotify(value: unknown): value is NotifyFrame {
	if (!value || typeof value !== "object") return false;
	const frame = value as Partial<NotifyFrame>;
	return (
		frame.v === WIRE_VERSION &&
		frame.type === "notify" &&
		validId(frame.requestId) &&
		(frame.kind === "idle" || frame.kind === "busy") &&
		validTimestamp(frame.at) &&
		(frame.status === undefined ||
			(typeof frame.status === "string" &&
				isWellFormedText(frame.status) &&
				codePointLength(frame.status) <= NOTIFY_STATUS_MAX_CHARS))
	);
}