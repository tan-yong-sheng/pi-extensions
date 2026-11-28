// bash-result.ts — shared readers for a bash `tool_result` event.
//
// The result-annotation extensions (git-push-annotations, chain-exit-code)
// both need the exit code and the text output. Reading the SDK shape here
// keeps it in one place, the same reason lib/bash-tool-call.ts owns tool_call.

/** Exit code from a bash tool result's structured content, when present. */
export function bashExitCode(event: { structuredContent?: unknown }): number | undefined {
  const sc = event.structuredContent;
  if (sc && typeof sc === "object" && !Array.isArray(sc)) {
    const code = (sc as Record<string, unknown>).exit_code;
    if (typeof code === "number") return code;
  }
  return undefined;
}

/** Concatenated text of a tool result's content blocks (images contribute nothing). */
export function bashOutputText(event: {
  content: { type: string; text?: string }[];
}): string {
  return event.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}
