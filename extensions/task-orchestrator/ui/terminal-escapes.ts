// terminal-escapes.ts
//
// One owning module for stripping terminal control sequences from
// task-derived text (M1, 2026-09-27). escapeXml (five-entity replace)
// leaves ESC/C0/C1/OSC/CSI intact, and notification bodies reach a
// display:true sink plus the /tasks overlay — so every renderer of
// task-derived bytes strips FIRST, then XML-escapes. Kept in its own
// module so notification-format.ts, subagent-output.ts, chain-graph.ts,
// and background-task-inspector.ts share one implementation with no
// import cycle (notification-format ↔ subagent-output already import
// each other). The escape-sequence patterns themselves live in
// lib/output-limits.ts, because the peer layer needs the same ones and must
// not import from ui/.

import { stripTerminalSequences } from "../../lib/output-limits.ts";

/** Strip terminal control sequences so task-derived text can't drive the
 * user's terminal (M1: OSC-8 link forgery, cursor movement, title/bell/
 * clipboard). The escape grammar itself lives in `stripTerminalSequences` -
 * read its contract there; this wrapper drops what that one deliberately
 * leaves, the C0 controls except \n and \t, DEL and the C1 controls.
 *
 * Note that the shared helper ends an unterminated string control at the end
 * of its own line, so text after it on that line is removed with the
 * sequence. A truncated CSI is tighter: it loses only its own introducer and
 * parameters, and the byte that stopped it stays. Plain text (no escapes)
 * passes through byte-identical. */
export function stripTerminalEscapes(value: string): string {
	return stripTerminalSequences(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");
}
