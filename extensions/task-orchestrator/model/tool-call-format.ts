/**
 * One-line rendering for a tool call, shared by the inline subagent card and
 * the task overlay's Details pane.
 *
 * Why this module exists: both surfaces answer the same question — "what is
 * this agent doing?" — with the same line (`→ read /path:1-400`). They live on
 * opposite sides of a layering rule, though: `ui/` must not import
 * `subagents/subagent.ts`, which spawns `pi` processes. A second copy under
 * `ui/` would drift the first time a tool is added here, and the two surfaces
 * would disagree about the same log.
 *
 * Callers learn: hand me a tool name, its args and a colour function, and I
 * return exactly one line. What stays inside: the per-tool shapes, path
 * shortening, per-argument preview caps, and the unknown-tool fallback.
 *
 * Args are expected to be safe display text. The caller strips terminal
 * escapes from task-derived values BEFORE calling: this module emits
 * intentional ANSI through `themeFg`, so a caller cannot strip escapes
 * afterwards without stripping the colours it asked for.
 */
import * as os from "node:os";

/** One item of agent activity: prose it wrote, or a tool it ran. The inline
 * card builds these from live messages; the overlay builds them from a
 * background task's `--mode json` log. Both render through `formatToolCall`,
 * which is why the type lives here rather than beside either producer. */
export type DisplayItem =
	| { type: "text"; text: string }
	| { type: "toolCall"; name: string; args: Record<string, any> };

export function formatToolCall(toolName: string, args: Record<string, unknown>, themeFg: (color: any, text: string) => string): string {
	// The log is UNTRUSTED JSON: a malformed or version-skewed event can carry
	// a number where a path belongs. These coercions keep the render total —
	// a bad field degrades to the fallback instead of throwing inside the
	// overlay's draw. The inline card's own args are always strings, so they
	// pass through unchanged.
	const asText = (value: unknown, fallback: string): string =>
		typeof value === "string" && value ? value : fallback;
	const asCount = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value) ? value : undefined;
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};
	switch (toolName) {
		case "bash": {
			const command = asText(args.command, "...");
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = asText(args.file_path, asText(args.path, "..."));
			const filePath = shortenPath(rawPath);
			const offset = asCount(args.offset);
			const limit = asCount(args.limit);
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = asText(args.file_path, asText(args.path, "..."));
			const filePath = shortenPath(rawPath);
			const content = asText(args.content, "");
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = asText(args.file_path, asText(args.path, "..."));
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = asText(args.path, ".");
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = asText(args.pattern, "*");
			const rawPath = asText(args.path, ".");
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = asText(args.pattern, "");
			const rawPath = asText(args.path, ".");
			return themeFg("muted", "grep ") + themeFg("accent", `/${pattern}/`) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		default: {
			const argsStr = JSON.stringify(args ?? {}) ?? "{}";
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}