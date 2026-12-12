// json-event-port.ts — the child's narrow port of Pi's JSON-mode projection.
//
// The compatibility contract (docs/specs/subagent-control-channel.md, "The
// child's log stays byte-compatible"): the readers in
// delivery/subagent-output.ts consume only `tool_execution_start` and
// `message_end`, and both pass through Pi's own JSON-mode projection
// unchanged. Pi's `toJsonEvent` is NOT importable (not a root export, and
// `./modes/json-event.js` is outside the package `exports` map), so this
// module carries a narrow port of that projection: every event passes
// through unchanged except `message_update`, which is rewritten with the
// `partial` field dropped — exactly what the projection does.
// `message_update` is never read by the log readers; emitting it projected
// keeps `pueue log` streaming live deltas like the real child does.
//
// Faithful to dist/modes/json-event.js for every well-formed event. The one
// deliberate difference: the original THROWS on a `message_update` whose
// message is not an assistant message or whose toolcall_start content is not
// a tool call. A throw inside a session subscriber propagates through
// AgentSession._emit and can kill the run; the log readers never consume
// `message_update`, so a malformed one is dropped here instead of crashing
// the child. Every other event type passes through byte-identically.

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectAssistantMessageEvent(event: JsonRecord): JsonRecord {
	if (event.type === "toolcall_start") {
		const partial = event.partial;
		const contentIndex = event.contentIndex;
		const content = isRecord(partial) && Array.isArray(partial.content) ? partial.content : undefined;
		const toolCall = typeof contentIndex === "number" ? content?.[contentIndex] : undefined;
		if (!isRecord(toolCall) || toolCall.type !== "toolCall") {
			const { partial: _partial, ...rest } = event;
			return rest;
		}
		const { partial: _partial, ...deltaEvent } = event;
		return { ...deltaEvent, id: toolCall.id, toolName: toolCall.name };
	}
	if (!("partial" in event)) return event;
	const { partial: _partial, ...deltaEvent } = event;
	return deltaEvent;
}

/** Project one session event into the JSON-mode wire shape. Returns undefined
 * for a `message_update` that cannot be projected (non-assistant message) —
 * the readers do not consume it, and dropping beats emitting a wrong shape. */
export function projectEvent(event: unknown): unknown {
	if (!isRecord(event) || event.type !== "message_update") return event;
	const message = event.message;
	if (!isRecord(message) || message.role !== "assistant") return undefined;
	return {
		type: "message_update",
		usage: message.usage,
		assistantMessageEvent: projectAssistantMessageEvent(
			isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : {},
		),
	};
}
