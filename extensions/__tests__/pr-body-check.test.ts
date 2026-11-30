import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  bashCommand,
  hasDoorBlastRadiusPair,
  headingsOf,
  isPrCreate,
  missingSections,
  normalizeHeading,
  prBodyNote,
  prFromCreateOutput,
  PR_BODY_TEMPLATE,
  registerPrBodyCheck,
  SECTION_ORDER,
  type GhResult,
  type RunGh,
} from "../pr-body-check.ts";

function bashResult(command: string, output: string, exitCode = 0) {
  return {
    toolCallId: "call-1",
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text: output }],
    structuredContent: { exit_code: exitCode },
    isError: exitCode !== 0,
  };
}

function fakePi() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(name, fn);
    },
  };
  return { handlers, pi: pi as unknown as ExtensionAPI };
}

const CTX = { cwd: "/repo" };
const CREATE_OUTPUT = "https://github.com/acme/widgets/pull/42\n";

/** A `gh` stub returning a fixed PR body. */
function ghWithBody(body: string | undefined): { runGh: RunGh; calls: string[][] } {
  const calls: string[][] = [];
  const runGh: RunGh = async (args) => {
    calls.push(args);
    const result: GhResult =
      body === undefined
        ? { ok: false, stdout: "", stderr: "not found" }
        : { ok: true, stdout: JSON.stringify({ body }), stderr: "" };
    return result;
  };
  return { runGh, calls };
}

/** Register the hook with a stubbed gh and fire one bash tool_result. */
async function fireCreate(body: string | undefined, output = CREATE_OUTPUT) {
  const { handlers, pi } = fakePi();
  const { runGh, calls } = ghWithBody(body);
  registerPrBodyCheck(pi, runGh);
  const handler = handlers.get("tool_result");
  expect(handler).toBeDefined();
  const result = await handler!(bashResult("gh pr create --fill", output), CTX);
  return { result, calls };
}

const textOf = (result: unknown): string =>
  ((result as { content?: { type: string; text?: string }[] })?.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");

describe("pr create detection", () => {
  it("matches gh pr create", () => {
    expect(isPrCreate("gh pr create --fill")).toBe(true);
    expect(isPrCreate("cd app && gh pr create -t x")).toBe(true);
  });

  it("rejects other gh commands", () => {
    expect(isPrCreate("gh pr view 12")).toBe(false);
    expect(isPrCreate("gh pr checks 12")).toBe(false);
    expect(isPrCreate("git push origin main")).toBe(false);
  });

  it("extracts the PR number and slug from create output", () => {
    expect(prFromCreateOutput("https://github.com/acme/widgets/pull/42\n")).toEqual({
      slug: "acme/widgets",
      number: 42,
    });
  });

  it("returns undefined when the URL is absent", () => {
    expect(prFromCreateOutput("pull request created")).toBeUndefined();
  });

  it("reads the command from input or toolCall arguments", () => {
    expect(bashCommand({ input: { command: "gh pr create" } })).toBe("gh pr create");
    expect(bashCommand({ toolCall: { arguments: { command: "gh pr create" } } })).toBe(
      "gh pr create",
    );
    expect(bashCommand({ input: {} })).toBeUndefined();
  });
});

describe("heading normalization", () => {
  it("lowercases, collapses space and drops trailing punctuation", () => {
    expect(normalizeHeading("## Merge Danger:")).toBe("merge danger");
    expect(normalizeHeading("Merge   Risk")).toBe("merge risk");
    expect(normalizeHeading("### blast radius ##")).toBe("blast radius");
  });

  it("finds headings at any level", () => {
    expect(headingsOf("# Title\n\n## Merge Danger\n\ntext\n### Details\n")).toEqual([
      "title",
      "merge danger",
      "details",
    ]);
  });
});

describe("section detection", () => {
  it("reports every section missing from an empty body", () => {
    expect(missingSections("")).toEqual([...SECTION_ORDER]);
  });

  it("reports nothing when all three headings are present", () => {
    const body = "## Summary\n\nx\n## Evidence\n\ny\n## Merge Danger\n\nz\n";
    expect(missingSections(body)).toEqual([]);
  });

  it("names only the missing sections, in template order", () => {
    const body = "## Summary\n\nAdds a thing.\n";
    expect(missingSections(body)).toEqual(["evidence", "mergeDanger"]);
  });

  it("accepts section aliases", () => {
    const body = "# Overview\n\n## Verification\n\n## Risk\n\n";
    expect(missingSections(body)).toEqual([]);
  });

  it("accepts the Door/Blast Radius field pair as Merge Danger", () => {
    const body = "## Summary\n\n## Evidence\n\n**Door:** two-way\n**Blast Radius:** one file\n";
    expect(missingSections(body)).toEqual([]);
  });

  it("requires both field markers, not one", () => {
    expect(hasDoorBlastRadiusPair("**Door:** two-way\n")).toBe(false);
    expect(hasDoorBlastRadiusPair("**Blast Radius:** one file\n")).toBe(false);
    expect(hasDoorBlastRadiusPair("**Door:** two-way\n**Blast Radius:** one file\n")).toBe(true);
  });

  it("does not match a heading that merely contains the words", () => {
    expect(missingSections("## Merge Danger Checklist\n")).toContain("mergeDanger");
  });

  it("treats a section with only a colon variant as present", () => {
    expect(missingSections("## Summary:\n\n## Evidence:\n\n## Merge Danger:\n")).toEqual([]);
  });
});

describe("prBodyNote", () => {
  it("names the PR, the missing sections and the template", () => {
    const note = prBodyNote(42, ["evidence", "mergeDanger"]);
    expect(note).toContain("PR #42");
    expect(note).toContain("missing 2 template sections: Evidence, Merge Danger");
    expect(note).toContain(PR_BODY_TEMPLATE);
    expect(note).toContain("gh pr view 42 --json body");
  });

  it("uses the singular for one missing section", () => {
    expect(prBodyNote(1, ["summary"])).toContain("missing 1 template section: Summary");
  });

  it("stays ASCII", () => {
    // eslint-disable-next-line no-control-regex
    expect(prBodyNote(1, ["summary"])).not.toMatch(/[^\x00-\x7F]/);
  });

  it("fits the note ceiling", () => {
    const note = prBodyNote(123456, [...SECTION_ORDER]);
    expect(note.length).toBeLessThanOrEqual(1600);
  });
});

describe("pr-body-check tool_result handler", () => {
  it("appends a note naming the missing sections", async () => {
    const { result, calls } = await fireCreate("## Summary\n\nAdds a thing.\n");
    expect(calls).toEqual([["pr", "view", "42", "--json", "body"]]);
    const text = textOf(result);
    expect(text).toContain("PR #42");
    expect(text).toContain("Evidence, Merge Danger");
    expect(text).toContain("## Merge Danger");
  });

  it("stays quiet when all three sections are present", async () => {
    const body = "## Summary\n\n## Evidence\n\n## Merge Danger\n";
    const { result } = await fireCreate(body);
    expect(result).toBeUndefined();
  });

  it("stays quiet when the Door/Blast Radius pair stands in for Merge Danger", async () => {
    const body = "## Summary\n\n## Evidence\n\n**Door:** two-way\n**Blast Radius:** one file\n";
    const { result } = await fireCreate(body);
    expect(result).toBeUndefined();
  });

  it("stays quiet when gh fails, rather than guessing", async () => {
    const { result } = await fireCreate(undefined);
    expect(result).toBeUndefined();
  });

  it("stays quiet when the create output has no PR URL", async () => {
    const { result, calls } = await fireCreate("## Summary\n", "pull request created\n");
    expect(result).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("ignores other gh commands", async () => {
    const { handlers, pi } = fakePi();
    const { runGh, calls } = ghWithBody("## Summary\n");
    registerPrBodyCheck(pi, runGh);
    const handler = handlers.get("tool_result")!;
    expect(await handler(bashResult("gh pr view 1", "x"), CTX)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("ignores failed bash results", async () => {
    const { handlers, pi } = fakePi();
    const { runGh, calls } = ghWithBody("## Summary\n");
    registerPrBodyCheck(pi, runGh);
    const handler = handlers.get("tool_result")!;
    expect(await handler(bashResult("gh pr create", "x", 1), CTX)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("ignores non-bash events", async () => {
    const { handlers, pi } = fakePi();
    const { runGh, calls } = ghWithBody("## Summary\n");
    registerPrBodyCheck(pi, runGh);
    const handler = handlers.get("tool_result")!;
    expect(await handler({ toolName: "read", input: {} }, CTX)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("passes structuredContent through so the tool result keeps its data", async () => {
    const { result } = await fireCreate("## Summary\n");
    expect((result as { structuredContent?: unknown })?.structuredContent).toEqual({
      exit_code: 0,
    });
  });
});
