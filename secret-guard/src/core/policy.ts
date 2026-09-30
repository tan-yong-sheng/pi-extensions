import type { ScanResult } from "./types.js";

export const MAX_SCAN_CHARS = 8192;
/** Tail window for oversized inputs; the middle stays unscanned (see windowsForScan). */
export const TAIL_SCAN_CHARS = 4096;

export function shouldSkipInput(
  text: string,
  source?: string,
  streamingBehavior?: string,
): boolean {
  if (source !== undefined && source !== "interactive") return true;
  if (streamingBehavior !== undefined) return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("/")) return true;
  if (trimmed.startsWith("!")) return true;
  return false;
}

/** Oversized inputs scan head + tail. Head-only truncation let padding-pushed secrets pass; the middle stays unscanned (budget residual, see plan.md). */
export function windowsForScan(text: string): string[] {
  if (text.length <= MAX_SCAN_CHARS) return [text];
  return [text.slice(0, MAX_SCAN_CHARS), text.slice(-TAIL_SCAN_CHARS)];
}

/** Pure decision for the input guard: leaks need a dialog in TUI, continue headless. `strict` withholds in headless too, for scanner unavailability only — a confirmed leak still continues there, since blocking a prompt with no dialog only produces a silent no-op run. */
export function decideInput(
  result: ScanResult,
  hasUI: boolean,
  strict = false,
): { action: "continue" } | { action: "handled"; reason: "unavailable" } | { action: "needs_dialog" } {
  if (result.clean) return { action: "continue" };
  if (result.unavailable) {
    if (!hasUI && !strict) return { action: "continue" };
    return { action: "handled", reason: "unavailable" };
  }
  if (!hasUI) return { action: "continue" };
  return { action: "needs_dialog" };
}
