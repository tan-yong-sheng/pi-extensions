/**
 * Shared prompt-cache safety helpers for Pi extensions.
 *
 * These helpers cannot control provider caching directly. They make the
 * model-visible tool surface deterministic and keep volatile tool output
 * bounded so extensions preserve as much reusable prefix as possible.
 */

function normalize(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[Circular]";
	seen.add(value);

	if (Array.isArray(value)) {
		const normalized = value.map((item) => normalize(item, seen));
		seen.delete(value);
		return normalized;
	}

	const record = value as Record<string, unknown>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) {
		sorted[key] = normalize(record[key], seen);
	}
	seen.delete(value);
	return sorted;
}

/** Serialize JSON-compatible data with deterministic object-key ordering. */
export function stableJson(value: unknown, space = 0): string {
	const normalized = normalize(value, new WeakSet<object>());
	return JSON.stringify(normalized, null, space) ?? String(normalized);
}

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

/** Bound structured output while keeping the model-visible result valid JSON. */
export function boundedJson(
	value: unknown,
	maxChars: number,
	label = "tool output",
): string {
	if (maxChars <= 0) return "";
	const text = stableJson(value);
	if (text.length <= maxChars) return text;

	const makeEnvelope = (preview: string) =>
		stableJson({
			truncated: true,
			label,
			originalChars: text.length,
			preview,
		});
	let low = 0;
	let high = text.length;
	let best = makeEnvelope("");
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const candidate = makeEnvelope(text.slice(0, middle));
		if (candidate.length <= maxChars) {
			best = candidate;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	if (best.length <= maxChars) return best;
	return maxChars >= 2 ? "{}" : "0";
}

/**
 * Count tokens from the previous prompt that were not reused this time.
 * Newly appended content is excluded from the miss calculation.
 */
export function prefixMissTokens(
	previousPromptTokens: number | undefined,
	currentPromptTokens: number,
	cacheRead: number,
): number {
	if (previousPromptTokens === undefined) return 0;
	return Math.max(
		0,
		Math.min(previousPromptTokens, currentPromptTokens) - cacheRead,
	);
}
