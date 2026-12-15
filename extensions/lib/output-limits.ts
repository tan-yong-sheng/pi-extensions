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
 * The SDK's pi-tui exports a `stripTerminalSequences` too, and
 * `ui/message-section.ts` uses that one. This is deliberately a separate
 * function: the SDK's version leaves the C1 introducers, the charset
 * designations and an unterminated sequence's parameters on the line, and it
 * lets an unterminated sequence swallow the rest of a multi-line value. The
 * peer layer needs the stronger behaviour and must not reach into the UI
 * layer, so the shared copy lives here.
 *
 * A caller that strips only control bytes removes each sequence's ESC byte and
 * leaves its parameters behind, so `\u001b[31mred\u001b[0m` reads as
 * `[31mred [0m` in the line a human is looking at. Removing the whole sequence
 * is the difference between text a terminal shows and text it obeys.
 *
 * Each introducer is matched in both its forms: the 7-bit ESC-prefixed one and
 * the single-byte C1 one (0x9B for CSI, 0x9D for OSC). A peer can send either,
 * and a pass that handled only ESC left the C1 form's parameters on the line.
 *
 * The CSI pattern follows the real grammar - parameter bytes, then
 * intermediate bytes, then a final byte - so a colon-separated colour
 * (`ESC [ 38:5:196 m`) and a private mode (`ESC [ ? 25 l`) are removed whole. A
 * pattern that stopped at the first letter would leave `[38:5:196m` behind,
 * and that residue is printable.
 *
 * An OSC ends where a terminal ends it: at a BEL, at the string terminator
 * `ESC \`, at the C1 terminator, or at the end of the input when none of those
 * arrive. Its body is lazy and may carry a lone ESC, so a malformed sequence
 * is still removed whole without a greedy scan eating the text after it. The
 * body excludes BEL, so every scan advances at most to the next BEL - the
 * whole pass stays linear in the input, which matters because a peer can send
 * a megabyte and `cleanLine` strips before it truncates.
 *
 * A charset designation is `ESC` then one of `( ) * + - . /` then a final
 * byte. The whole set is matched, not just the `(` and `)` that name G0 and G1:
 * a peer that sends `ESC * B` would otherwise leave `*B` on the line.
 *
 * The string controls are OSC (`ESC ]`) and its siblings DCS (`ESC P`), SOS
 * (`ESC X`), PM (`ESC ^`) and APC (`ESC _`), each with a single-byte C1 form.
 * They all carry a body up to a terminator, and a body left on the line is the
 * same residue as a leftover CSI. The terminator differs: only OSC ends at a
 * BEL, while the others end at ST alone (ECMA-48), so a BEL inside a DCS body
 * must not cut the match short and leave the rest of that body on the line.
 * Every body is bounded to one line: the callers include whole multi-line
 * outputs, and an unterminated sequence must not swallow the lines after it.
 *
 * Anything still left is matched by the ESC grammar itself - an introducer,
 * any intermediate bytes, one final byte - so a form this pass does not name
 * (a charset designation, a keypad mode, a private two-byte command) is still
 * removed whole rather than left as printable residue. A stray ESC with
 * nothing after it is dropped too: it cannot be printed, and it is the byte a
 * caller's control-byte pass would have to leave for the line to be safe.
 *
 * What the function does NOT promise is that the text survives: an unterminated
 * string control ends at its own end of line, so a line holding one loses the
 * rest of that line. A peer chooses this text; the alternative is letting it
 * choose how the caller's terminal renders everything after it. A truncated
 * CSI is tighter - it loses only its own introducer and parameters, and the
 * byte that stopped it is kept. */
export function stripTerminalSequences(value: string): string {
	return (
		value
			// A doubled introducer: the first ESC is stray, because a final byte is
			// never ESC. This runs first, before any pass can delete the sequence
			// the second ESC starts and leave the first one adjacent to printable
			// text, where the ESC grammar would then eat that text.
			.replace(/\u001b+(?=\u001b|\u009b)/g, "")
			// String controls, in one pass and in introducer order. Separate passes
			// let the first delete the terminator the second needs, and the second
			// then run to the end of the line: a DCS whose body holds an OSC used
			// to take the text after it. OSC ends at BEL, ST or end of line; the
			// others end at ST alone.
			.replace(
				/(?:(?:\u001b\]|\u009d)(?:[^\n\u0007]*?(?:\u0007|\u001b\\|\u009c|$))|(?:\u001b[PX^_]|[\u0090\u0098\u009e\u009f])[^\n]*?(?:\u001b\\|\u009c|$))/gm,
				"",
			)
			// CSI: parameters, intermediates, then a final byte. Two passes, so a
			// truncated sequence cannot eat the next one: the first removes only
			// complete sequences, and the second removes what is left of a
			// truncated one - its introducer and every byte that could belong to
			// its parameter or intermediate phase - stopping at the first byte
			// that belongs to something else. A single pass that consumed a
			// terminator would swallow the following ESC and turn that real
			// sequence into printable residue.
			.replace(/(?:\u001b\[|\u009b)[0-?]*[ -\/]*[@-~]/g, "")
			.replace(/(?:\u001b\[|\u009b)[\x20-\x3f]*/g, "")
			// The ESC grammar itself: introducer, intermediates, one final byte. A
			// sequence that ends before its final byte still loses its
			// intermediates, so `ESC (` leaves nothing rather than `(`.
			.replace(/\u001b[\x20-\x2f]*(?:[\x30-\x7e]|$)/gm, "")
			// Anything left is a stray ESC, which cannot be printed.
			.replace(/\u001b/g, "")
	);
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
	return stripTerminalSequences(value).replace(CONTROL_BYTES, "");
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
	return stripTerminalSequences(value).replace(CONTROL_BYTES, (ch) => (ch === "\n" ? ch : ""));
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
