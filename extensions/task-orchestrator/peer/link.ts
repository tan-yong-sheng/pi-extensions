// link.ts
//
// Transport for peer messaging: Unix-socket (or Windows named-pipe) client
// and server, ported from npm:pi-cross-session@2.4.0 (MIT).
//
// Seam: bytes on a socket. This module knows the frame protocol and the
// socket hygiene checks; it does not know what a message means, who may
// send one, or where the durable copy lives. Those decisions arrive as
// injected callbacks so the service layer owns policy.

import { connect, createServer, type Server, type Socket } from "node:net";
import { lstatSync } from "node:fs";
import { getuid } from "node:process";
import {
	CAPABILITY,
	DeliveryError,
	FIRST_LINE_TIMEOUT_MS,
	MAX_FRAME_BYTES,
	SEND_TIMEOUT_MS,
	encodeFrame,
	equalSecret,
	frameReader,
	isHello,
	isMessage,
	isNotify,
	isResponse,
	messageKeyFor,
	type HelloFrame,
	type MessageFrame,
	type NotifyFrame,
	type Peer,
	type PublicPeer,
	type ResponseFrame,
} from "./protocol.ts";
import type { Admission } from "./protocol.ts";
import { RETRYABLE_RECEIPT_CODES } from "./protocol.ts";

/** Refuse a socket path that is not exactly the one this peer registered,
 * is a symlink, is not a socket, is group/world accessible, or belongs to
 * another uid. Every check is a hard refusal: a peer socket is a capability,
 * not a hint. */
export function vetSocketPath(socketPath: string, instanceId: string, socketPathFor: (id: string) => string) {
	if (socketPath !== socketPathFor(instanceId)) {
		throw new DeliveryError("unsafe_endpoint", "Peer socket path does not match this instance");
	}
	let stat;
	try {
		stat = lstatSync(socketPath);
	} catch {
		throw new DeliveryError("missing_endpoint", `Peer socket is gone: ${socketPath}`);
	}
	if (stat.isSymbolicLink()) throw new DeliveryError("unsafe_endpoint", "Peer socket is a symlink");
	if (!stat.isSocket()) throw new DeliveryError("unsafe_endpoint", "Peer endpoint is not a socket");
	if ((stat.mode & 0o077) !== 0) throw new DeliveryError("unsafe_endpoint", "Peer socket is group/world accessible");
	if (typeof getuid === "function" && stat.uid !== getuid()) {
		throw new DeliveryError("unsafe_endpoint", "Peer socket has a foreign owner");
	}
}

export type ExchangeOptions = {
	peer: Peer;
	from: Peer | null;
	message?: MessageFrame;
	/** Presence push instead of a message (ADR-0009). One-shot: hello,
	 * then the notify frame, then one response. */
	notify?: NotifyFrame;
	timeoutMs?: number;
	signal?: AbortSignal;
	socketPathFor: (id: string) => string;
};

/** One request/response exchange on a single connection: hello, then
 * optionally the message frame, then exactly one response frame. The whole
 * exchange shares one deadline and one abort signal. */
export function exchange(options: ExchangeOptions): Promise<ResponseFrame> {
	const { peer, from, message, notify, socketPathFor } = options;
	const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const socket = connect(peer.socketPath);
		let settled = false;
		let buffer = "";
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let bytes = 0;
		const finish = (error?: DeliveryError, frame?: ResponseFrame) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			if (error) reject(error);
			else if (frame) resolve(frame);
			else reject(new DeliveryError("invalid_response", "Peer closed the connection without a response"));
		};
		const fail = (code: string, text: string) => finish(new DeliveryError(code, text));
		const onAbort = () => fail("cancelled", "Send cancelled");
		const timer = setTimeout(() => fail("timeout", `Peer did not answer within ${timeoutMs}ms`), timeoutMs);
		if (options.signal?.aborted) {
			onAbort();
			return;
		}
		options.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			vetSocketPath(peer.socketPath, peer.instanceId, socketPathFor);
		} catch (error) {
			finish(error as DeliveryError);
			return;
		}

		const hello: HelloFrame = {
			v: 1,
			type: "hello",
			requestId: message?.requestId ?? notify?.requestId ?? `probe-${Date.now()}`,
			token: peer.token,
			target: { id: peer.id, instanceId: peer.instanceId },
			capabilities: [CAPABILITY],
			...(from && { from: { id: from.id, instanceId: from.instanceId, token: from.token } }),
		};

		socket.on("connect", () => {
			socket.write(encodeFrame(hello));
			if (message) socket.write(encodeFrame(message));
			else if (notify) socket.write(encodeFrame(notify));
		});

		socket.on("data", (chunk: Buffer) => {
			for (const byte of chunk) bytes += 1;
			if (bytes > MAX_FRAME_BYTES) {
				fail("invalid_response", "Peer response exceeds the frame limit");
				return;
			}
			try {
				buffer += decoder.decode(chunk, { stream: true });
			} catch {
				fail("invalid_frame", "Peer response is not valid UTF-8");
				return;
			}
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line.trim()) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					fail("invalid_response", "Peer response is not JSON");
					return;
				}
				if (!isResponse(parsed)) {
					fail("invalid_response", "Peer response is not a valid response frame");
					return;
				}
				const expected = message?.requestId ?? notify?.requestId ?? hello.requestId;
				if (parsed.requestId !== expected) {
					fail("invalid_response", "Peer response requestId does not match the request");
					return;
				}
				if (parsed.peer && (parsed.peer.id !== peer.id || parsed.peer.instanceId !== peer.instanceId)) {
					fail("wrong_endpoint", "Peer response came from a different session");
					return;
				}
				finish(undefined, parsed);
				return;
			}
		});

		socket.on("error", (error) => {
			if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED" || (error as NodeJS.ErrnoException).code === "ENOENT") {
				fail("missing_endpoint", "Peer socket is gone");
				return;
			}
			fail("transport_error", error.message);
		});
		socket.on("close", () => {
			if (!settled) fail("connection_closed", "Peer closed the connection");
		});
	});
}

/** Status strings the receiver reports. Kept as literals because the
 * durable outbox classifies them. Only the first three are receipts the
 * sender may treat as delivered. */
export type ReceiptStatus =
	| "accepted"
	| "submitted"
	| "queued"
	| "dropped"
	| "dropped_cancelled"
	| "refused"
	| "queue_full"
	| "expired"
	| "injection_failed";

export const RECEIPT_OK = new Set<ReceiptStatus>(["accepted", "submitted", "queued"]);

/** Statuses the sender retries on (see `RETRYABLE_RECEIPT_CODES` in
 * protocol.ts). A refusal with one of these codes means the message did
 * not land, so the receiver must not keep it in its dedup window: the
 * sender's retry carries the same messageId.
 *
 * This set is the shared one, not a second hand-kept list: a retryable
 * refusal returned after the commit has to be released from the dedup
 * window, and a list kept apart from the codes the receiver actually
 * returns would miss one. `busy` and `rate_limited` are refused before
 * `commit`, so they never reach the release below and releasing them
 * would be a no-op. */
export const RETRYABLE_REFUSALS: ReadonlySet<string> = RETRYABLE_RECEIPT_CODES;

export type ConnectionHost = {
	/** This session's own registration, or null when not registered. */
	current(): Peer | null;
	/** True once shutdown started; queued rows are dropped, not delivered. */
	shuttingDown(): boolean;
	/** True when the latched refusal is set (observed cancellation). */
	stopped(): boolean;
	/** Inbound mode: whether this session accepts peer messages at all. */
	accepting(): boolean;
	/** Resolve a hello's `from` claim against live registrations. Returns
	 * null when the sender has no valid registration: the claim is then
	 * unauthenticated and the message is refused. */
	describeSender(from: { id: string; instanceId: string; token: string }): PublicPeer | null;
	/** Two-phase admission for one message frame. */
	admit(sender: PublicPeer, frame: MessageFrame): Admission;
	/** Deliver an admitted message to the host. Returns the receipt status. */
	deliver(sender: PublicPeer, frame: MessageFrame, key: string): Promise<ReceiptStatus>;
	/** Called with every response we send, so the ledger stays accurate. */
	onRespond?(key: string, status: string): void;
	/** Called for a message this session refuses before handing it to the
	 * host, so a receiver's history still shows what it turned away. */
	noteRefusal?(sender: PublicPeer, frame: MessageFrame, status: string): void;
	/** Called for an authenticated notify frame (ADR-0009). Presence is
	 * not a message: no admission, no dedup, no ledger. */
	notify?: NotifyHost;
};

export type NotifyHost = {
	onNotify?(sender: PublicPeer, frame: NotifyFrame): void;
};

const MAX_LINES_PER_CONNECTION = 2;
const FIRST_LINE_TIMEOUT = FIRST_LINE_TIMEOUT_MS;

/** Handle one inbound connection: hello, then message, then one response.
 * Each line has its own deadline; a connection that stalls is dropped. */
export function handleConnection(socket: Socket, host: ConnectionHost) {
	const current = host.current();
	let lines = 0;
	let hello: HelloFrame | null = null;
	let sender: PublicPeer | null = null;
	let messageKey = "";
	let timer: NodeJS.Timeout | null = null;

	const arm = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => socket.destroy(), FIRST_LINE_TIMEOUT);
	};
	arm();

	const respond = (requestId: string, ok: boolean, status: string, error?: string) => {
		const frame: ResponseFrame = {
			v: 1,
			type: "response",
			requestId,
			ok,
			status,
			...(error && { error }),
			capabilities: [CAPABILITY],
			code: status,
			state: status,
			retryable: !ok && RETRYABLE_RECEIPT_CODES.has(status),
			next: ok
				? "Query status on this incarnation; admission/submission is not processing or durable delivery"
				: new DeliveryError(status, error ?? status).next,
			...(ok && current && { peer: { id: current.id, instanceId: current.instanceId, pid: current.pid } }),
		};
		if (messageKey) host.onRespond?.(messageKey, status);
		socket.write(encodeFrame(frame));
	};

	const reader = frameReader(
		(line) => {
			lines += 1;
			if (lines > MAX_LINES_PER_CONNECTION) return false;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				return false;
			}
			if (lines === 1) {
				if (!isHello(parsed)) return false;
				if (!current) return false;
				if (!equalSecret(parsed.token, current.token)) return false;
				if (parsed.target.id !== current.id || parsed.target.instanceId !== current.instanceId) return false;
				hello = parsed;
				arm();
				return true;
			}
			if (!hello) return false;
			if (isNotify(parsed)) {
				const frame = parsed;
				const from = hello.from;
				if (!from) return false;
				const described = host.describeSender({ id: from.id, instanceId: from.instanceId, token: from.token });
				if (!described) {
					respond(frame.requestId, false, "unknown_sender", "No live registration for this sender");
					socket.end();
					return false;
				}
				host.notify?.onNotify?.(described, frame);
				respond(frame.requestId, true, "ok");
				socket.end();
				return false;
			}
			if (!isMessage(parsed)) return false;
			const frame = parsed;
			const from = hello.from;
			if (!from) return false;
			const described = host.describeSender({ id: from.id, instanceId: from.instanceId, token: from.token });
			if (!described) {
				respond(frame.requestId, false, "unknown_sender", "No live registration for this sender");
				socket.end();
				return false;
			}
			sender = described;
			messageKey = messageKeyFor(sender.instanceId, frame.messageId);
			// Policy refusals run before admission.commit(): a committed
			// messageId/text sits in the dedup window, so the sender's
			// durable retry would be refused as a duplicate and its row
			// dropped. These mirror deliver()'s first branches; deliver()
			// keeps its own checks for state that flips mid-flight.
			//
			// A latched receiver is NOT refused here: it holds the message
			// (deliver() queues it) and answers "queued", so the sender's
			// durable row is confirmed against a promise the receiver
			// keeps. Refusing here used to destroy the message while the
			// sender kept retrying it for days.
			if (host.shuttingDown()) {
				host.noteRefusal?.(sender, frame, "dropped");
				respond(frame.requestId, false, "dropped");
				socket.end();
				return false;
			}
			if (!host.accepting()) {
				host.noteRefusal?.(sender, frame, "refused");
				respond(frame.requestId, false, "refused");
				socket.end();
				return false;
			}
			const admission = host.admit(sender, frame);
			if (!admission.admitted) {
				host.noteRefusal?.(sender, frame, admission.reason);
				respond(frame.requestId, false, admission.reason);
				socket.end();
				return false;
			}
			admission.commit();
			void host
				.deliver(sender, frame, messageKey)
				.then((status) => {
					// A retryable refusal (a full queue) leaves the message
					// undelivered, but the sender keeps the row pending and
					// retries it with the same messageId. The dedup record
					// written above would refuse that retry as a duplicate
					// and drop the message, so release it for exactly those
					// statuses.
					if (!RECEIPT_OK.has(status) && RETRYABLE_REFUSALS.has(status)) {
						admission.release?.();
					}
					respond(frame.requestId, RECEIPT_OK.has(status), status);
					socket.end();
				})
				.catch((error) => {
					respond(frame.requestId, false, "injection_failed", error instanceof Error ? error.message : String(error));
					socket.end();
				});
			return false;
		},
		() => {
			socket.destroy();
			return false;
		},
	);

	socket.on("data", (chunk: Buffer) => reader(chunk));
	socket.on("error", () => socket.destroy());
	socket.on("close", () => {
		if (timer) clearTimeout(timer);
	});
}

export type PeerServer = {
	server: Server;
	close(): Promise<void>;
};

export function listenPeer(socketPath: string, host: ConnectionHost): PeerServer {
	const server = createServer((socket) => handleConnection(socket, host));
	return {
		server,
		close: () =>
			new Promise((resolve) => {
				server.close(() => resolve());
				(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
			}),
	};
}