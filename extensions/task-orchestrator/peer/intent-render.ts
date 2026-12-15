// intent-render.ts
//
// How an intent is shown (ADR-0017).
//
// Seam: pure. The overlay renders the label on the peer row and the paths
// in the detail pane; the peer listing renders the label on one line.
// The theme and the width arrive as arguments, so nothing here knows
// about the TUI.

import { cleanLine } from "./protocol.ts";
import { cleanPath, INTENT_LABEL_MAX_CHARS, INTENT_MAX_PATHS, type PeerIntent } from "./intent.ts";

/** The intent as the overlay sees it: the row carries no timestamp,
 * because a row shows what is current, not when it was taken. Derived
 * from the published shape so a field added there cannot silently never
 * reach the row or the pane. */
export type DisplayIntent = Omit<PeerIntent, "at">;

/** Normalize an intent for display: the label is one clean line, and the
 * paths are kept verbatim or dropped. A path is a name, so cleaning it
 * would show a file the peer did not touch; an unbounded or
 * control-carrying one is dropped instead. */
export function renderedIntent(intent: DisplayIntent | undefined): DisplayIntent | undefined {
	if (!intent) return undefined;
	const label = cleanLine(intent.label, INTENT_LABEL_MAX_CHARS);
	if (!label) return undefined;
	const paths: string[] = [];
	for (const path of intent.paths ?? []) {
		if (paths.length >= INTENT_MAX_PATHS) break;
		const named = cleanPath(path);
		if (named) paths.push(named);
	}
	return { label, ...(paths.length > 0 ? { paths } : {}) };
}

/** The intent as the peer listing shows it: one field on one line. */
export function intentSuffix(intent: DisplayIntent | undefined): string {
	const rendered = renderedIntent(intent);
	return rendered ? ` intent=${rendered.label}` : "";
}

/** The intent lines for the overlay's detail pane: the label, then the
 * paths under it. The theme is the overlay's; the module does not know
 * how the TUI colors things, it only asks for the colors it wants.
 *
 * A label is cut to the width (an ellipsis marks the cut). A path is not:
 * a cut path names a file the peer did not touch, so one that does not
 * fit is dropped instead.
 *
 * `text` is the overlay's own measuring kit, an argument for the same
 * reason the theme is: this module must not import the TUI. It also buys
 * correctness that a hand-rolled count cannot - a column is not a code
 * point (a CJK character is two columns) and a cut must not land inside
 * a grapheme (a flag, a ZWJ emoji, a skin-tone pair). */
export function intentDetailLines(
	intent: DisplayIntent | undefined,
	theme: { fg(color: string, text: string): string },
	width: number,
	text: { truncate(value: string, width: number, ellipsis: string): string },
): string[] {
	const rendered = renderedIntent(intent);
	if (!rendered) return [];
	const budget = Math.max(0, width);
	if (budget === 0) return [];
	// The ellipsis is part of the width the truncator respects, so the cut
	// and its marker always fit together.
	const lines = [
		theme.fg("accent", text.truncate(` intent: ${rendered.label}`, budget, "…")),
	];
	for (const path of rendered.paths ?? []) {
		const line = `   ${path}`;
		// A path that only just does not fit is dropped, never cut: a cut
		// path names a file the peer did not touch.
		if (text.truncate(line, budget, "") !== line) continue;
		lines.push(`   ${theme.fg("dim", path)}`);
	}
	return lines;
}
