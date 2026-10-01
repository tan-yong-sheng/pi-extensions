// Pure, model-facing helpers lifted out of the extension entry point.
//
// These lived inside index.ts, which has no test file: nothing imports a Pi
// extension entry point, because the entry point's job is to register itself
// with the host. That made them untestable, and matchingTools in particular is
// the whole value proposition of the browser tool loader — the model cannot
// name a browser tool from memory, it searches for one. A scoring or tie-break
// bug there makes tools unfindable, silently.
//
// Nothing here imports the SDK or touches host state, so it sits beside the
// tool catalog it reads.

import { isRecord } from "../core/args.ts";
import {
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  type BrowserToolName,
} from "./catalog.ts";

/** Session-entry key under which the enabled tool set is persisted. */
export const ACTIVE_TOOLS_ENTRY = "web-browser-active-tools";

/** Render call arguments as a compact `key=value key="quoted value"` string. */
export function renderArguments(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => {
      let text = typeof value === "string" ? value : JSON.stringify(value);
      if (text.length > 60) text = `${text.slice(0, 57)}...`;
      return `${key}=${/\s|["\\]/.test(text) ? JSON.stringify(text) : text}`;
    })
    .join(" ");
}

/**
 * Recover the enabled tool set from the newest matching session entry.
 *
 * Returns [] when nothing has been persisted yet, which is the correct
 * "nothing was explicitly chosen" signal rather than an error.
 */
export function restoreActiveTools(ctx: {
  sessionManager: { getBranch(): readonly unknown[] };
}): BrowserToolName[] {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== ACTIVE_TOOLS_ENTRY
    )
      continue;
    // A matching entry is authoritative even when its payload is unusable.
    // Continuing the scan instead would resurrect an older, stale selection —
    // re-enabling tools the newest entry had turned off. Fail closed.
    if (!isRecord(entry.data) || !Array.isArray(entry.data.tools)) return [];
    return entry.data.tools.filter(
      (name: unknown): name is BrowserToolName =>
        typeof name === "string" &&
        TOOL_NAMES.includes(name as BrowserToolName),
    );
  }
  return [];
}

/**
 * Rank catalog tools against a free-text query, best three first.
 *
 * Scoring is a plain substring count over name + title + description, with a
 * name tie-break so the result is deterministic for a given query. Returning
 * fewer than three on a weak match is deliberate: a wrong tool name costs the
 * model a round trip, an honest short list costs it nothing.
 */
export function matchingTools(query: string): BrowserToolName[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return TOOL_NAMES.map((name) => {
    const definition = TOOL_DEFINITIONS[name];
    const haystack =
      `${name} ${definition.title} ${definition.description}`.toLowerCase();
    const score = terms.reduce(
      (total, term) => total + (haystack.includes(term) ? 1 : 0),
      0,
    );
    return { name, score };
  })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.name.localeCompare(right.name),
    )
    .slice(0, 3)
    .map(({ name }) => name);
}
