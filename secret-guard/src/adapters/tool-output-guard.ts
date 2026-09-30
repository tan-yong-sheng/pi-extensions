/** Tool-result guard: thin seam over pi.on("tool_result"). */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { strictEnabled } from "../core/config.js";
import { notifyWarning } from "../core/notify.js";
import {
  hasCertBegin,
  isPartialPrivateKey,
  isPrivateTailOnly,
  hasPrivateEnd,
} from "../core/pem.js";
import { scan, type ConfidenceThreshold } from "../core/scanner.js";
import { getBetterleaksBin } from "./betterleaks-bin.js";

type TextBlock = { type: "text"; text: string };
type NonTextBlock = { type: "image"; data: string; mimeType: string };

const BLOCKED_MESSAGE =
  "Tool output withheld because it may contain a secret or could not be scanned safely.";

function blockedResult(nonTextBlocks: NonTextBlock[] = []) {
  return {
    content: [{ type: "text" as const, text: BLOCKED_MESSAGE }, ...nonTextBlocks],
    details: undefined,
    isError: true,
  };
}

export type ToolOutputGuardOptions = {
  getBin?: () => string | null;
  confidence?: ConfidenceThreshold;
  /** Withhold an unscannable tool result in headless too (default: PI_SECRET_GUARD_STRICT). */
  strict?: boolean;
};

/** Pending heads are a counter, not a flag, so overlapping same-path reads can't collapse. Pathless results share one sentinel key, or a split `cat` head would pass the scan. In-memory, reset per session. */
const PATHLESS_KEY = "\0pathless";
const partialPrivateKeyPaths = new Map<string, number>();

export function resetPartialPrivateKeyPaths(): void {
  partialPrivateKeyPaths.clear();
}

function addPendingHead(path: string): void {
  // The sentinel is capped at one: a pathless result can't be attributed to a file,
  // so an uncapped head would withhold every later pathless result in the session.
  if (path === PATHLESS_KEY) {
    partialPrivateKeyPaths.set(path, 1);
    return;
  }
  partialPrivateKeyPaths.set(path, (partialPrivateKeyPaths.get(path) ?? 0) + 1);
}

function hasPendingHead(path: string): boolean {
  return (partialPrivateKeyPaths.get(path) ?? 0) > 0;
}

function resolveTail(path: string): void {
  const pending = (partialPrivateKeyPaths.get(path) ?? 0) - 1;
  if (pending <= 0) partialPrivateKeyPaths.delete(path);
  else partialPrivateKeyPaths.set(path, pending);
}

/** Consumes a pending head when this result closes the pair. The sentinel always closes: it is single-use, so a key fragment in one pathless result cannot withhold results for the rest of the session. */
function resolveHeadForResult(headKey: string, text: string): void {
  if (headKey === PATHLESS_KEY || hasPrivateEnd(text)) resolveTail(headKey);
}

export function registerToolOutputGuard(
  pi: ExtensionAPI,
  opts?: ToolOutputGuardOptions,
): void {
  const getBin = opts?.getBin ?? getBetterleaksBin;
  const confidence = opts?.confidence;
  const strict = opts?.strict ?? strictEnabled();

  pi.on("tool_result", async (event, ctx) => {
    const blocks = event.content.filter(
      (c): c is TextBlock => (c as TextBlock).type === "text",
    );
    const nonTextBlocks = event.content.filter(
      (c): c is NonTextBlock => c.type !== "text",
    );
    if (blocks.length === 0) return;
    const text = blocks.map((b) => b.text).join("\n");
    if (!text.trim()) return;
    // Narrow once off a single cast. The second cast to `{ input: { path:
    // string } }` does not overlap `ToolResultEvent`, and re-casting threw
    // away the narrowing the typeof check had already established.
    const input = (event as { input?: { path?: unknown } }).input;
    const path = typeof input?.path === "string" ? input.path : undefined;

    // CERT has no betterleaks rule, so check it in JS.
    if (hasCertBegin(text)) return blockedResult(nonTextBlocks);

    // Count heads before checking pending state: parallel tool_results from
    // one block would otherwise race (a tail resolving first sees an empty set),
    // and a second head for the same path must still increment the counter.
    const headKey = path ?? PATHLESS_KEY;
    // Snapshot before the early returns below, or it is always false: a result with a
    // pending head has already returned by the time it would be read. Only a head that
    // predates this result may pair with its END — one registered mid-scan is another
    // read's, and resolving it would unblock that read's real tail.
    const pendingAtStart = hasPendingHead(headKey);
    if (isPartialPrivateKey(text)) {
      addPendingHead(headKey);
      return blockedResult(nonTextBlocks);
    }
    if (pendingAtStart) {
      resolveHeadForResult(headKey, text);
      return blockedResult(nonTextBlocks);
    }
    // An END without its BEGIN is a key fragment too, and this check needs no scanner.
    // Before the scan so an unavailable scanner cannot pass the fragment through.
    if (isPrivateTailOnly(text)) return blockedResult(nonTextBlocks);

    let result;
    try {
      result = await scan(text, {
        bin: getBin(),
        signal: ctx.signal,
        confidence,
      });
    } catch {
      // getBin/scan threw (fail-closed TUI, fail-open headless unless strict).
      if (!ctx.hasUI && !strict) {
        // Never fail open past a head that appeared while this scan was in flight;
        // withhold without resolving, the counter is not ours to spend. Defensive
        // today, since getBin() runs before the await and cannot have raced — but
        // the invariant belongs to the fail-open, not to the line that awaits.
        if (hasPendingHead(headKey)) return blockedResult(nonTextBlocks);
        notifyWarning(
          ctx,
          "could not scan tool output (betterleaks unavailable or interrupted) — passing it through (headless).",
        );
        return;
      }
      return blockedResult(nonTextBlocks);
    }
    if (result.clean) {
      // A head registered while this scan awaited belongs to another read, so this
      // result may be its tail: withhold, and leave its counter alone.
      if (hasPendingHead(headKey)) {
        if (pendingAtStart) resolveHeadForResult(headKey, text);
        return blockedResult(nonTextBlocks);
      }
      return;
    }
    if (result.unavailable && !ctx.hasUI && !strict) {
      // An unavailable scan is not a clean bill of health, and this result waited on a
      // process: a head may have appeared meanwhile, making this its tail.
      if (hasPendingHead(headKey)) return blockedResult(nonTextBlocks);
      notifyWarning(
        ctx,
        "could not scan tool output (betterleaks unavailable or interrupted) — passing it through (headless).",
      );
      return;
    }
    // Same rule as the clean path: only a head that predates this scan may be resolved.
    if (pendingAtStart && hasPrivateEnd(text)) resolveTail(headKey);
    return blockedResult(nonTextBlocks);
  });
}
