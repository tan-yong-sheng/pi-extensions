/**
 * Shared prompt-output safety helpers for Pi extensions.
 *
 * These helpers do NOT control provider caching, and nothing here measures
 * whether a cache hit occurred — cache metrics are not exposed to extensions on
 * ExtensionAPI, so that question cannot be answered from inside an extension.
 *
 * What they do is bounded and verifiable:
 *   - boundedText caps how much model-visible text an extension can emit, which
 *     is context-overflow insurance, not a cache optimisation.
 *   - positiveLimit reads a positive int from the environment with a safe
 *     fallback, so a bad or absent value degrades instead of throwing.
 *   - plainText strips control bytes from text an extension forwards into the
 *     model's context.
 */

/** Control bytes, ASCII and C1. */
const CONTROL_BYTES = /[\x00-\x1F\x7F-\x9F]/g;

/**
 * Terminal escape sequences: CSI (colours, cursor movement), OSC (titles,
 * hyperlinks) and charset selects.
 *
 * A caller that strips only control bytes removes each sequence's ESC byte and
 * leaves its parameters behind, so `\u001b[31mred\u001b[0m` reads as
 * `[31mred [0m` in the line a human is looking at. Removing the whole sequence
 * is the difference between text a terminal shows and text it obeys.
 *
 * The trailing OSC pattern catches one whose terminator never arrived: a
 * hostile or truncated input would otherwise leave `]8;;http://...` on the
 * line. It runs last, because the passes above can expose an introducer that
 * was not unterminated when first seen.
 *
 * The CSI pattern follows the real grammar - parameter bytes, then
 * intermediate bytes, then a final byte - so a colon-separated colour
 * (`ESC [ 38:5:196 m`) is removed whole. A pattern that stopped at the
 * first letter would leave `[38:5:196m` on the line, and that residue is
 * printable: a caller that strips only control bytes keeps it.
 *
 * It matches up to the end of the input, excluding only BEL, and stops at
 * nothing else. A malformed OSC such as `ESC ] payload ESC [` carries an ESC
 * that is not a terminator, and a pattern that stopped at that ESC would
 * remove the introducer alone and leave `]payload` on the line - the residue
 * the whole pass exists to prevent.
 *
 * An OSC ends where a real terminal ends it: at a BEL, at the string
 * terminator `ESC \`, or at an ESC that begins some other sequence. The body
 * is matched lazily and may carry an ESC, so the pass stops at the first real
 * terminator instead of running to the end of the input and taking good text
 * with it. A lazy body also keeps two adjacent OSCs from merging into one
 * match. What is left over - an OSC with no terminator at all - falls to the
 * tail.
 */
export function stripTerminalSequences(value: string): string {
	return value
		.replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, "")
		.replace(/\u001b[()][0-9A-B]/g, "")
		.replace(/\u001b\][^\u0007]*$/g, "");
}

/**
 * Strip control bytes, leaving printable text and UTF-8 glyphs alone.
 *
 * A branch name, a base ref, or a remote name can come from a cloned
 * repository — `git config`, the remote HEAD symref, or `gh`'s answer about an
 * existing PR — so it is attacker-influenced before the user ever pushes. Once
 * such a value is forwarded into the model's context it is read as text the
 * user is looking at, and a control byte can rewrite what a terminal shows or
 * split a line into two. Stripping them keeps the value readable as the name
 * it is.
 *
 * Newline and tab are control bytes too, and they are stripped here on
 * purpose: the callers are single-line names, and a name carrying a newline is
 * not a name — it is a second line trying to be read as one.
 */
export function plainText(value: string): string {
	return value.replace(CONTROL_BYTES, "");
}

/**
 * Strip control bytes but keep line breaks.
 *
 * `plainText` strips newlines too, which is right for a single-line value: a
 * name carrying a newline is not a name. A listing is the opposite case — one
 * line per item is the whole point — so the line breaks are the structure and
 * everything else (escape sequences, carriage returns, the rest of the C0
 * range) still has to go.
 */
export function plainTextMultiline(value: string): string {
	return value.replace(CONTROL_BYTES, (ch) => (ch === "\n" ? ch : ""));
}

/** Parse a positive environment-configured limit with a safe fallback. */
export function positiveLimit(
	value: string | undefined,
	fallback: number,
): number {
	const parsed = Number(value);
	const floored = Math.floor(parsed);
	return Number.isFinite(floored) && floored > 0 ? floored : fallback;
}

/** A UTF-16 high surrogate sitting at the end of a truncated string. */
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;

/** Cut at `max` code units without ever ending on half an astral character. */
function cutSafely(value: string, max: number): string {
	const cut = value.slice(0, max);
	return HIGH_SURROGATE_AT_END.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Cut `value` to at most `max` code units without splitting a grapheme
 * cluster.
 *
 * A code-unit cut can land inside an astral pair (a broken surrogate), a
 * base character and its combining mark (a broken accent), or a ZWJ emoji
 * sequence (a broken family). `Intl.Segmenter` sees the clusters, so the
 * cut falls between them and the result is always whole characters.
 *
 * Falls back to the plain code-unit cut where `Intl.Segmenter` is
 * unavailable; the astral guard of `cutSafely` still applies there.
 */
export function cutByGrapheme(value: string, max: number): string {
	if (max <= 0) return "";
	if (value.length <= max) return value;
	if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
		return cutSafely(value, max);
	}
	let cut = "";
	const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	for (const { segment } of segmenter.segment(value)) {
		if (cut.length + segment.length > max) break;
		cut += segment;
	}
	return cut;
}

/** A UTF-16 low surrogate sitting at the START of a tail-cut string. */
const LOW_SURROGATE_AT_START = /^[\uDC00-\uDFFF]/;

/** Drop a leading half of an astral character. A tail cut can land on one; the
 * head cut's high-surrogate guard cannot see it. */
function dropLowSurrogateAtStart(value: string): string {
	return LOW_SURROGATE_AT_START.test(value) ? value.slice(1) : value;
}

/** Bound plain text while preserving a useful, explicit truncation marker. */
export function boundedText(
	text: string,
	maxChars: number,
	label = "tool output",
): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const marker = `\n\n[${label} truncated: ${text.length} characters total]`;
	// Both branches cut code units, and a caller-supplied label can contain an
	// astral character just as easily as the text can. The marker branch was
	// the one originally missed: boundedText("long text here", 4, "😀")
	// returned "\n\n[\ud83d".
	if (marker.length >= maxChars) return cutSafely(marker, maxChars);
	return cutSafely(text, maxChars - marker.length) + marker;
}

/** Bound plain text to its TAIL, with an explicit truncation marker.
 *
 * `boundedText` keeps the HEAD, which is right for a tool result the model
 * reads from the start. A LOG TAIL is the opposite: the newest bytes are the
 * ones that matter, and a head-keeping bound silently drops them — the pane
 * labelled "Recent Logs" would show the OLDEST end of the window it fetched
 * and throw away what just happened.
 *
 * The marker names the cut honestly: how many characters survived, out of how
 * many there were, and that the END is what is shown. It has to be honest
 * about its own cost too — the marker spends part of the budget, so the count
 * it states is the count that actually survived, and the two are settled
 * together. A bound too small for the marker keeps the tail and drops the
 * notice: the log is worth more than the sentence about it.
 */
export function boundedTail(
	text: string,
	maxChars: number,
	label = "output",
): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const prefix = `\n\n[${label} truncated: showing the last `;
	const suffix = ` characters of ${text.length}]`;
	// The kept count and the marker's length depend on each other (the count
	// is part of the marker), so try the digit widths: the first one whose
	// candidate really has that many digits is the exact solution, because
	// count + marker then equals the bound to the character.
	for (let digits = 1; digits <= 8; digits++) {
		const kept = maxChars - prefix.length - suffix.length - digits;
		if (kept <= 0) break;
		if (String(kept).length !== digits) continue;
		const content = text.slice(text.length - kept);
		return dropLowSurrogateAtStart(content) + `${prefix}${kept}${suffix}`;
	}
	// No room for an honest marker: show the tail itself.
	return dropLowSurrogateAtStart(cutSafely(text.slice(-maxChars), maxChars));
}
