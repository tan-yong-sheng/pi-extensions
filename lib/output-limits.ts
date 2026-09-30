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

/** Bound plain text while preserving a useful, explicit truncation marker. */
export function boundedText(
	text: string,
	maxChars: number,
	label = "tool output",
): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	const marker = `\n\n[${label} truncated: ${text.length} characters total]`;
	if (marker.length >= maxChars) return marker.slice(0, maxChars);
	return text.slice(0, maxChars - marker.length) + marker;
}
