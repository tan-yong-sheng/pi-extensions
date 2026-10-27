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
 */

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
 * many there were, and that the END is what is shown.
 */
export function boundedTail(
	text: string,
	maxChars: number,
	label = "output",
): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const marker = `\n\n[${label} truncated: showing the last ${maxChars} characters of ${text.length}]`;
	if (marker.length >= maxChars) return cutSafely(marker, maxChars);
	const kept = text.slice(text.length - (maxChars - marker.length));
	return dropLowSurrogateAtStart(kept) + marker;
}
