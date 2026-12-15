// intent-render.ts
//
// How an intent is shown (ADR-0017).
//
// Seam: pure. The overlay renders the label on the peer row and the paths
// in the detail pane; the peer listing renders the label on one line.
// The theme and the width arrive as arguments, so nothing here knows
// about the TUI.

import { cleanLine } from "./protocol.ts";
import { cleanPath, INTENT_LABEL_MAX_CHARS, INTENT_MAX_PATHS } from "./intent.ts";

/** The intent as the overlay sees it: the row carries no timestamp,
 * because a row shows what is current, not when it was taken. */
export type DisplayIntent = {
	label: string;
	paths?: string[];
};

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
 * how the TUI colors things, it only asks for the colors it wants. */
export function intentDetailLines(
	intent: DisplayIntent | undefined,
	theme: { fg(color: string, text: string): string },
): string[] {
	const rendered = renderedIntent(intent);
	if (!rendered) return [];
	const lines = [` ${theme.fg("accent", `intent: ${rendered.label}`)}`];
	for (const path of rendered.paths ?? []) {
		lines.push(`   ${theme.fg("dim", path)}`);
	}
	return lines;
}
