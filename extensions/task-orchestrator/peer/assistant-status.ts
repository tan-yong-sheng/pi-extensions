// assistant-status.ts
//
// The one-line status an idle notify carries (ADR-0011): the first line of
// the assistant's last text in the turn that just settled. Kept in its own
// module so index.ts only wires the hook, and so the extraction is unit
// testable without a Pi runtime.

import { oneLine } from "./notify-status.ts";

/** The first line of the last assistant text part in `message`, or undefined
 * when the message carries no assistant text. Non-assistant messages and
 * tool-call-only messages both yield undefined. */
export function assistantStatus(message: unknown): string | undefined {
	const msg = message as { role?: unknown; content?: unknown } | null;
	if (msg?.role !== "assistant") return undefined;
	const content = msg.content;
	if (!Array.isArray(content)) return undefined;
	for (let index = content.length - 1; index >= 0; index -= 1) {
		const part = content[index] as { type?: unknown; text?: unknown } | null;
		if (part?.type !== "text" || typeof part.text !== "string") continue;
		const line = oneLine(part.text);
		if (line) return line;
	}
	return undefined;
}
