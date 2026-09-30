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
 *   - stableNames makes a prompt-visible list deterministic, which is a
 *     necessary-but-not-sufficient precondition for prefix caching. The
 *     provider still has to hit.
 */

/** Deduplicate and sort names used in a prompt-visible tool list. */
export function stableNames(names: readonly string[]): string[] {
	return [...new Set(names)].sort((left, right) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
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
