/**
 * XML-escaping for text that reaches pi's notification formatting.
 *
 * Single source of truth: this function was triplicated byte-for-byte across
 * chain-graph.ts, index.ts and notification-format.ts, and the copies had
 * already diverged on naming (`defaultEscapeXml` vs `escapeXml`) — one got
 * fixed at some point and two did not, which is exactly how a divergence bug
 * starts.
 *
 * chain-graph.ts takes it as an injectable parameter and defaults to this one;
 * index.ts and notification-format.ts call it directly.
 */
export function escapeXml(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}