import { describe, expect, test } from "bun:test";
import { TOOL_NAMES } from "./catalog.ts";
import {
  ACTIVE_TOOLS_ENTRY,
  matchingTools,
  renderArguments,
  restoreActiveTools,
} from "./search.ts";

// These three lived inside index.ts, which has no test file: nothing imports a
// Pi extension entry point. matchingTools is the whole value proposition of the
// browser tool loader — the model searches for a tool rather than naming one —
// so a scoring or tie-break bug here makes tools unfindable and says nothing.

describe("matchingTools", () => {
  test("matches on description text, not only on the tool name", () => {
    // "navigate" appears in the back/forward/open descriptions and in no tool
    // name at all, so this fails the moment scoring stops reading descriptions.
    expect(matchingTools("navigate")).toEqual(["back", "forward", "open"]);
  });

  test("breaks equal scores alphabetically, so the same query always ranks alike", () => {
    // All three score 1 above. Without the name tie-break the order would be
    // whatever the sort happened to produce, and the loader would return a
    // different set run to run for the same question.
    expect(matchingTools("navigate")).toEqual(["back", "forward", "open"]);
  });

  test("caps the result at three", () => {
    // "a" is a substring of many descriptions.
    expect(matchingTools("a").length).toBe(3);
  });

  test("returns nothing for a query that matches nothing", () => {
    expect(matchingTools("zzzz")).toEqual([]);
  });

  test("tokenises on non-alphanumerics and ignores case", () => {
    expect(matchingTools("get text")).toEqual(matchingTools("GET-TEXT"));
    expect(matchingTools("get text")).toContain("get");
  });

  test("only ever returns real catalog tools", () => {
    for (const query of ["click", "screenshot", "download file", "a", "tab"]) {
      for (const name of matchingTools(query)) {
        expect(TOOL_NAMES).toContain(name);
      }
    }
  });
});

describe("renderArguments", () => {
  test("renders only the arguments that carry information", () => {
    expect(
      renderArguments({ selector: "#e1", text: "hello world", n: 3, u: undefined, z: null, e: "" }),
    ).toBe('selector=#e1 text="hello world" n=3');
  });

  test("quotes any value containing whitespace, quotes or backslashes", () => {
    expect(renderArguments({ q: 'has "quotes"' })).toBe('q="has \\"quotes\\""');
  });

  test("truncates long values with an ellipsis instead of flooding the UI", () => {
    const out = renderArguments({ long: "x".repeat(80) });
    expect(out).toBe(`long=${"x".repeat(57)}...`);
  });

  test("renders nothing for an empty argument set", () => {
    expect(renderArguments({})).toBe("");
  });
});

describe("restoreActiveTools", () => {
  const entry = (tools: unknown[]) => ({
    type: "custom",
    customType: ACTIVE_TOOLS_ENTRY,
    data: { tools },
  });
  const withBranch = (branch: unknown[]) => ({
    sessionManager: { getBranch: () => branch },
  });

  test("returns empty when nothing has been persisted", () => {
    expect(restoreActiveTools(withBranch([]))).toEqual([]);
  });

  test("returns empty when no entry matches, rather than throwing", () => {
    expect(restoreActiveTools(withBranch([{ type: "message" }]))).toEqual([]);
  });

  test("recovers the enabled set from the newest matching entry", () => {
    // Re-enabling tools appends; the newest entry is the live one. Scanning
    // forwards here would resurrect a stale selection after /rewind.
    expect(
      restoreActiveTools(withBranch([entry(["click"]), { type: "message" }, entry(["fill", "wait"])])),
    ).toEqual(["fill", "wait"]);
  });

  test("drops names that are not strings or not real tools", () => {
    expect(restoreActiveTools(withBranch([entry(["click", "nope", 42, null])]))).toEqual(["click"]);
  });

  test("a malformed newest entry fails closed instead of restoring an older selection", () => {
    // Continuing the scan here would re-enable tools the newest entry had
    // turned off, which is the opposite of what the newest state says.
    expect(
      restoreActiveTools(
        withBranch([
          entry(["click"]),
          { type: "custom", customType: ACTIVE_TOOLS_ENTRY, data: { tools: "corrupt" } },
        ]),
      ),
    ).toEqual([]);
  });

  test("a newest entry whose payload is missing entirely also fails closed", () => {
    expect(
      restoreActiveTools(
        withBranch([
          entry(["click"]),
          { type: "custom", customType: ACTIVE_TOOLS_ENTRY },
        ]),
      ),
    ).toEqual([]);
  });
});
