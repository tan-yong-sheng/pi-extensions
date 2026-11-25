// peer-transport.ts
//
// Adapter between the Pi tool-call outcome shape and the transport-neutral
// `PeerSendResult` the outbox classifies.
//
// The outbox must not import the Pi SDK, so this module knows only the
// outcome SHAPE (isError flag, text content, details object), never the SDK
// types. index.ts owns the actual `ctx.executeTool("send_pi_message", ...)`
// call and hands the outcome here.

import type { PeerSendResult } from "./peer-outbox.ts";

export type ToolOutcome = {
	isError?: boolean;
	result?: {
		content?: Array<{ type: string; text?: string }>;
		details?: unknown;
	};
};

/** Upstream `send_pi_message` success shape: details.status is one of
 * "submitted" | "queued" | "accepted". */
function statusFromDetails(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	const status = (details as { status?: unknown }).status;
	return typeof status === "string" ? status : undefined;
}

function messageIdFromDetails(details: unknown): string | undefined {
	if (!details || typeof details !== "object") return undefined;
	const id = (details as { messageId?: unknown }).messageId;
	return typeof id === "string" ? id : undefined;
}

function textOf(outcome: ToolOutcome): string {
	const content = outcome.result?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}

/** Turn a tool-call outcome into a transport result.
 *
 * A failed call carries the upstream error text, which starts with the
 * error code ("busy: ...", "stopped: Observed cancellation; ..."). The
 * code drives the classification; the text is kept as the row's reason. */
export function toPeerSendResult(outcome: ToolOutcome): PeerSendResult {
	const status = statusFromDetails(outcome.result?.details);
	if (outcome.isError) {
		const error = textOf(outcome).trim() || "send failed";
		return { status: "refused", error, retryable: false };
	}
	return {
		status: status ?? "submitted",
		messageId: messageIdFromDetails(outcome.result?.details),
		retryable: false,
	};
}
