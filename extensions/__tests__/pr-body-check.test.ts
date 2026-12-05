import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  bashCommand,
  createArgs,
  evaluatePrBodyGate,
  extractBody,
  hasDoorBlastRadiusPair,
  headingsOf,
  isPrCreate,
  missingSections,
  normalizeHeading,
  prBodyNote,
  prFromCreateOutput,
  PR_BODY_EXCEPTION_ENV,
  PR_BODY_TEMPLATE,
  registerPrBodyCheck,
  SECTION_ORDER,
  type GhResult,
  type RunGh,
} from "../pr-body-check.ts";
import type { ShellWord } from "../lib/shell-tokenize.ts";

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

/** The tokenizer words a direct extractBody test passes in. */
const plain = (...texts: string[]): ShellWord[] =>
  texts.map((text) => ({ text, expands: false }));

/** One word the shell expands at run time, e.g. `$(cat body.md)`. */
const expanding = (text: string): ShellWord => ({ text, expands: true });

/** The word text of a parsed create, for compact assertions. */
const createTexts = (command: string, cwd = "/repo"): string[] | undefined =>
  createArgs(command, cwd)?.args.map((word) => word.text);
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
      host: "github.com",
      number: 42,
    });
    expect(prFromCreateOutput("https://ghe.example.com/acme/widgets/pull/42\n")).toEqual({
      slug: "acme/widgets",
      host: "ghe.example.com",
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

  it("reports nothing when all six headings are present", () => {
    const body =
      "## Summary\n\nx\n## Evidence\n\ny\n## Testing\n\nt\n## Risk\n\nr\n## How to revert\n\nh\n## Merge Danger\n\nz\n";
    expect(missingSections(body)).toEqual([]);
  });

  it("names only the missing sections, in template order", () => {
    const body = "## Summary\n\nAdds a thing.\n";
    expect(missingSections(body)).toEqual([
      "evidence",
      "testing",
      "risk",
      "howToRevert",
      "mergeDanger",
    ]);
  });

  it("accepts section aliases", () => {
    const body =
      "# Overview\n\n## Verification\n\n## Test coverage\n\n## Risk assessment\n\n## Rollback\n\n## Blast Radius\n\n";
    expect(missingSections(body)).toEqual([]);
  });

  it("counts Testing, Risk and How to revert as their own sections", () => {
    // Regression: before the six-section template these headings counted as
    // Evidence, Merge Danger and nothing respectively.
    const body =
      "## Summary\n\nx\n## Testing\n\ny\n## Risk\n\nz\n## How to revert\n\nw\n## Merge Danger\n\nv\n";
    expect(missingSections(body)).toEqual(["evidence"]);
  });

  it("accepts the Door/Blast Radius field pair as Merge Danger", () => {
    const body =
      "## Summary\n\nx\n## Evidence\n\ny\n## Testing\n\nt\n## Risk\n\nr\n## How to revert\n\nh\n**Door:** two-way\n**Blast Radius:** one file\n";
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
    expect(
      missingSections(
        "## Summary:\n\n## Evidence:\n\n## Testing:\n\n## Risk:\n\n## How to revert:\n\n## Merge Danger:\n",
      ),
    ).toEqual([]);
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
    expect(calls).toEqual([["pr", "view", "42", "--json", "body", "--repo", "github.com/acme/widgets"]]);
    const text = textOf(result);
    expect(text).toContain("PR #42");
    expect(text).toContain("Evidence, Testing, Risk, How to revert, Merge Danger");
    expect(text).toContain("## Merge Danger");
  });

  it("uses the repo and host from the create URL when fetching the body", async () => {
    const { calls } = await fireCreate(
      "## Summary\n",
      "https://ghe.example.com/acme/widgets/pull/42\n",
    );
    expect(calls).toEqual([
      ["pr", "view", "42", "--json", "body", "--repo", "ghe.example.com/acme/widgets"],
    ]);
  });

  it("stays quiet when all six sections are present", async () => {
    const { result } = await fireCreate(FULL_BODY);
    expect(result).toBeUndefined();
  });

  it("stays quiet when the Door/Blast Radius pair stands in for Merge Danger", async () => {
    const body =
      "## Summary\n\nx\n## Evidence\n\ny\n## Testing\n\nt\n## Risk\n\nr\n## How to revert\n\nh\n**Door:** two-way\n**Blast Radius:** one file\n";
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

describe("createArgs", () => {
  it("returns the argv after gh pr create", () => {
    expect(createTexts("gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("cd app && gh pr create -t x -b body")).toEqual(["-t", "x", "-b", "body"]);
  });

  it("skips leading VAR=value assignments", () => {
    expect(createTexts("GH_HOST=x gh pr create --body b")).toEqual(["--body", "b"]);
  });

  it("returns undefined when no segment is gh pr create", () => {
    expect(createArgs("gh pr view 12", "/repo")).toBeUndefined();
    expect(createArgs("echo hi", "/repo")).toBeUndefined();
  });

  it("finds gh pr create inside bash -c", () => {
    expect(createTexts(`bash -c "gh pr create --body x"`)).toEqual(["--body", "x"]);
  });

  it("sees through prefix commands and absolute paths", () => {
    // Regression: these returned undefined, and undefined means allow, so a
    // wrapped create skipped the gate entirely (kody PRRT_kwDOU0tErc69kxCV).
    expect(createTexts("sudo gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("/usr/bin/gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("env GH_HOST=x gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("command gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("nice -n 5 gh pr create --fill")).toEqual(["--fill"]);
  });

  it("parses any shell -c flag, not only -c", () => {
    expect(createTexts(`bash -lc "gh pr create --body x"`)).toEqual(["--body", "x"]);
    expect(createTexts(`sh -ec "gh pr create --body x"`)).toEqual(["--body", "x"]);
  });

  it("follows cd inside a nested shell so --body-file resolves there", () => {
    // Regression: only the inner argv came back, so the body file was
    // resolved against the outer cwd (kody PRRT_kwDOU0tErc69kxPZ).
    expect(createArgs(`bash -c "cd sub && gh pr create -F body.md"`, "/repo")?.cwd).toBe(
      "/repo/sub",
    );
    expect(createArgs(`bash -c "cd /abs && gh pr create -F body.md"`, "/repo")?.cwd).toBe("/abs");
  });

  it("follows env --chdir so --body-file resolves there", async () => {
    const root = mkdtempSync(join(tmpdir(), "pr-body-"));
    const sub = join(root, "sub");
    mkdirSync(sub);
    writeFileSync(join(sub, "body.md"), FULL_BODY);
    const parsed = createArgs(`env --chdir=${sub} gh pr create --body-file body.md`, root);
    expect(parsed?.cwd).toBe(sub);
    expect(await extractBody(parsed?.args ?? [], parsed?.cwd ?? root)).toEqual({
      body: FULL_BODY,
    });
  });

  it("only rejects relative body files when env chdir is unknown", async () => {
    const relative = createArgs('env -C "$D" gh pr create --body-file f', "/repo")!;
    expect((await extractBody(relative.args, relative.cwd, relative.cwdUnknown)).uninspectable).toContain(
      "unknown cwd",
    );
    const inline = createArgs('env -C "$D" gh pr create --body inspectable', "/repo")!;
    expect(await extractBody(inline.args, inline.cwd, inline.cwdUnknown)).toEqual({body: "inspectable"});
    expect(createArgs("env -C=/tmp gh pr create --body-file f", "/repo")?.cwd).toBe(
      "/repo/=/tmp",
    );
    expect(createArgs("env -iC /tmp gh pr create --body-file f", "/repo")?.cwd).toBe("/tmp");
  });

  it("keeps the previous cwd for a cd target only the shell knows", () => {
    // Regression: the raw token text was treated as a path, so a body file
    // under a real repo root was reported unreadable
    // (kody PRRT_kwDOU0tErc69nc2r).
    expect(
      createArgs(`bash -c 'cd "$(git rev-parse --show-toplevel)" && gh pr create -F body.md'`, "/repo")
        ?.cwd,
    ).toBe("/repo");
    expect(createArgs(`bash -c 'cd $REPO && gh pr create -F body.md'`, "/repo")?.cwd).toBe("/repo");
    expect(createArgs(`bash -c 'cd ~/src && gh pr create -F body.md'`, "/repo")?.cwd).toBe("/repo");
  });

  it("sees through the rtk proxy and its executor subcommands", () => {
    // Regression: the rtk extension rewrites `gh pr create` to
    // `rtk gh pr create` before this gate runs, and the argv walk used to
    // stop at `rtk`, so the create returned undefined and skipped the gate.
    expect(createTexts("rtk gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("/usr/bin/rtk gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("rtk -v gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("sudo rtk gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("rtk bypass gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("rtk err gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts(`rtk run -c "gh pr create --fill"`)).toEqual(["--fill"]);
    expect(createTexts(`rtk run --command="gh pr create --fill"`)).toEqual(["--fill"]);
    expect(createTexts(`rtk err --shell bash "gh pr create --fill"`)).toEqual(["--fill"]);
    expect(createTexts("rtk err -- gh pr create --fill")).toEqual(["--fill"]);
    // Executor argv whose command word expands cannot be inspected: the
    // gate fails closed with an empty argv rather than letting the create
    // through.
    expect(createTexts('rtk bypass "$TOOL" pr create --fill')).toEqual([]);
    // The expansion can hide behind a prefix too.
    expect(createTexts('rtk bypass env "$TOOL" pr create --fill')).toEqual([]);
    // env -S re-parses its payload as the command line.
    expect(createTexts('env -S "$CMD" gh pr create --fill')).toEqual([]);
    expect(createTexts('env --split-string="$CMD gh pr create"')).toEqual([]);
    expect(createTexts('rtk bypass env -iS "$CMD" gh pr create --fill')).toEqual([]);
    // A non-expanding -S payload is re-parsed as the command line, with
    // operands after it appended.
    expect(createTexts("env -S 'gh pr create --fill'")).toEqual(["--fill"]);
    expect(createTexts("env -S 'gh pr' create --fill")).toEqual(["--fill"]);
    // A cluster -S consumes the next word as payload without
    // skipPrefixes realising, so it must not be appended twice.
    expect(createTexts("env -iS 'gh pr' create --fill")).toEqual(["--fill"]);
    expect(createTexts("env -S'FOO=1 gh pr create --fill'")).toEqual(["--fill"]);
    expect(createTexts("env -iS'FOO=1 gh pr create --fill'")).toEqual(["--fill"]);
    expect(createTexts("env -S'gh pr create --body before>after'")).toEqual([
      "--body",
      "before>after",
    ]);
    // sudo's -S is --stdin, not a split-string: the gate still sees gh.
    expect(createTexts("sudo -S gh pr create --fill")).toEqual(["--fill"]);
    // sudo does not split its command word: `'gh pr'` is one argv[0], so
    // sudo runs `gh pr` (not found) and no create happens.
    expect(createTexts("sudo -S 'gh pr' create --fill")).toBeUndefined();
    // Other env options that take a value via `=` assign it to the option;
    // they are not split-string payloads, so the create stays visible
    // (regression: `env --chdir=/tmp gh pr create` hid the create and the
    // blocking gate allowed it).
    expect(createTexts("env --chdir=/tmp gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("env --unset=FOO gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("env --chdir=/tmp gh pr create --body-file b.md")).toEqual([
      "--body-file",
      "b.md",
    ]);
    // env --chdir/-C sets the directory the create runs in, so a relative
    // --body-file resolves there rather than against the session cwd.
    expect(createArgs("env --chdir=/tmp gh pr create --body-file b.md", "/repo")?.cwd).toBe(
      "/tmp",
    );
    expect(createArgs("env -C /tmp gh pr create --body-file b.md", "/repo")?.cwd).toBe("/tmp");
    expect(createArgs("env --chdir sub gh pr create --body-file b.md", "/repo")?.cwd).toBe(
      "/repo/sub",
    );
    // env -C chains compose; unknown stays unknown; -iC -S skips its value.
    expect(createArgs("env -C a env -C b gh pr create --body-file f", "/s")?.cwd).toBe("/s/a/b");
    // GNU env applies only the last -C of one invocation.
    expect(createArgs("env -C a -C b gh pr create --body-file f", "/s")?.cwd).toBe("/s/b");
    // An inner absolute -C clears the outer unknown directory.
    const pinned = createArgs('env -C "$D" bash -c "env -C /abs gh pr create --body-file f"', "/s");
    expect(pinned?.cwd).toBe("/abs");
    expect(pinned?.cwdUnknown).toBeUndefined();
    expect(createArgs('env -C "$D" env -C . gh pr create --body-file f', "/s")?.cwdUnknown).toBe(true);
    expect(createArgs('env -C "$D" env -C /abs gh pr create --body-file f', "/s")?.cwd).toBe("/abs");
    expect(createArgs("env -iC /tmp env -S 'gh pr create --body-file f'", "/s")?.cwd).toBe("/tmp");
    // `time` is a prefix wrapper too: without it in PREFIX_COMMANDS the
    // parser stopped before `gh` and the create skipped the gate.
    expect(createTexts("time gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("time -p gh pr create --fill")).toEqual(["--fill"]);
    // Slot wrappers take positional operands between options and command:
    // taskset's mask (or -c cpu-list value) and chrt's priority.
    expect(createTexts("taskset 0 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("taskset -c 0 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("taskset -c0 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("taskset --cpu-list 0 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("taskset --cpu-list=0 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("chrt -f 10 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("chrt --fifo 10 gh pr create --fill")).toEqual(["--fill"]);
    expect(createTexts("chrt -T 1 -P 2 -D 3 -f 10 gh pr create --fill")).toEqual(["--fill"]);
    // A slot wrapper can itself wrap env -C: the body file resolves in the
    // directory env sets.
    expect(
      createArgs("taskset -c 0 env -C /tmp gh pr create --body-file f", "/s")?.cwd,
    ).toBe("/tmp");
    expect(
      createArgs("chrt -f 5 env -C /tmp gh pr create --body-file f", "/s")?.cwd,
    ).toBe("/tmp");
    // env -S payloads are walked as env options letter-by-letter, so a
    // cluster like -iC consumes its -C value before the command.
    expect(createTexts("env -S '-iC /tmp gh pr create --fill'")).toEqual(["--fill"]);
    expect(createArgs("env -S '-iC /tmp gh pr create --body-file f'", "/s")?.cwd).toBe(
      "/tmp",
    );
    // GNU getopt_long accepts unambiguous long-option prefixes, so `--ch`
    // is --chdir and `--sp` is --split-string at both levels.
    expect(createTexts("env -S '--sp \"gh pr create\" --fill'")).toEqual(["--fill"]);
    expect(createArgs("env -S '--ch /tmp gh pr create --body-file f'", "/s")?.cwd).toBe(
      "/tmp",
    );
    expect(createTexts("env --sp 'gh pr create --fill'")).toEqual(["--fill"]);
    expect(createArgs("env --ch /tmp gh pr create --body-file f", "/s")?.cwd).toBe("/tmp");
    // A nested -S inside a payload is re-split and re-parsed too.
    expect(createTexts(`env -S '-S "gh pr create" --fill'`)).toEqual(["--fill"]);
    // Only the last -C of one payload invocation applies.
    expect(createArgs("env -S '-C /a -C /b gh pr create --body-file f'", "/s")?.cwd).toBe(
      "/b",
    );
    // env -S escapes: unquoted \_ separates words, \c ends the payload,
    // and \_ inside double quotes becomes a space (one word).
    expect(createTexts("env -S 'gh\\_pr\\_create --fill'")).toEqual(["--fill"]);
    expect(createTexts('env -S \'"gh\\_pr create" --fill\'')).toBeUndefined();
    expect(createTexts("env -S 'gh pr\\c create --fill'")).toBeUndefined();
    // rtk's internal subcommands run nothing.
    expect(createArgs("rtk rewrite gh pr create --fill", "/repo")).toBeUndefined();
    expect(createArgs("rtk --help gh pr create", "/repo")).toBeUndefined();
    expect(createArgs("rtk err --help", "/repo")).toBeUndefined();
  });
});

const FULL_BODY =
  "## Summary\n\nx\n## Evidence\n\ny\n## Testing\n\nt\n## Risk\n\nr\n## How to revert\n\nh\n## Merge Danger\n\nz\n";

describe("extractBody", () => {
  it("reads --body and --body=X", async () => {
    expect(await extractBody(plain("--body", "hello"), "/repo")).toEqual({ body: "hello" });
    expect(await extractBody(plain("--body=hi"), "/repo")).toEqual({ body: "hi" });
  });

  it("reads -b value, -b=value and glued -bvalue", async () => {
    expect(await extractBody(plain("-b", "one"), "/repo")).toEqual({ body: "one" });
    expect(await extractBody(plain("-b=two"), "/repo")).toEqual({ body: "two" });
    expect(await extractBody(plain("-bthree"), "/repo")).toEqual({ body: "three" });
  });

  it("reads --body-file relative to cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), FULL_BODY);
    expect(await extractBody(plain("--body-file", "body.md"), dir)).toEqual({ body: FULL_BODY });
    expect(await extractBody(plain("--body-file", join(dir, "body.md")), "/other")).toEqual({
      body: FULL_BODY,
    });
  });

  it("reports uninspectable for generated or missing bodies", async () => {
    for (const flag of ["--fill", "--fill-first", "--web", "--editor", "--template", "t.md"]) {
      const args = flag === "t.md" ? ["--template", flag] : [flag];
      const result = await extractBody(plain(...args), "/repo");
      expect(result.body).toBeUndefined();
      expect(result.uninspectable).toBeDefined();
    }
    expect((await extractBody([], "/repo")).uninspectable).toContain("no `--body`");
  });

  it("reports uninspectable for substitutions, stdin and unreadable files", async () => {
    expect(
      (await extractBody([expanding("--body"), expanding("$(cat x)")], "/repo")).uninspectable,
    ).toContain("command substitution");
    expect((await extractBody(plain("--body-file", "-"), "/repo")).uninspectable).toContain(
      "stdin",
    );
    const missing = await extractBody(plain("--body-file", "nope.md"), "/repo");
    expect(missing.uninspectable).toContain("could not be read");
  });

  it("does not let a value flag swallow the body flag", async () => {
    const result = await extractBody(plain("--title", "My PR", "--body", FULL_BODY), "/repo");
    expect(result).toEqual({ body: FULL_BODY });
  });

  it("does not read a value flag's value as a glued -b body", async () => {
    expect(await extractBody(plain("--title", "-bogus", "--body", "real"), "/repo")).toEqual({
      body: "real",
    });
    expect(
      await extractBody(plain("-a", "-bob"), "/repo").then((r) => r.uninspectable),
    ).toContain("no `--body`");
  });

  it("accepts -F as the body-file shorthand", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), FULL_BODY);
    expect(await extractBody(plain("-F", "body.md"), dir)).toEqual({ body: FULL_BODY });
    expect(await extractBody(plain("-Fbody.md"), dir)).toEqual({ body: FULL_BODY });
  });

  it("blocks a variable the shell would expand", async () => {
    // Regression: single-quoted text was reported as a substitution because
    // the tokenizer had already stripped the quotes (kody PRRT_kwDOU0tErc69kxIj).
    const quoted = createArgs(`gh pr create --body "$PR_BODY"`, "/repo");
    const result = await extractBody(quoted?.args ?? [], quoted?.cwd ?? "/repo");
    expect(result.uninspectable).toContain("command substitution");
    expect(
      (await extractBody([{ text: "--body-file", expands: false }, expanding("$(cat body.md)")], "/repo"))
        .uninspectable,
    ).toContain("substitution");
  });

  it("keeps quoted dollar text as literal body text", async () => {
    const parsed = createArgs("gh pr create --body 'Fixes $schema handling'", "/repo");
    expect(await extractBody(parsed?.args ?? [], parsed?.cwd ?? "/repo")).toEqual({
      body: "Fixes $schema handling",
    });
    expect(await extractBody(plain("--body", "costs $100"), "/repo")).toEqual({
      body: "costs $100",
    });
  });

  it("rejects an oversized body file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    const file = join(dir, "big.md");
    writeFileSync(file, "x".repeat(1024 * 1024 + 1));
    const result = await extractBody(plain("--body-file", file), dir);
    expect(result.uninspectable).toContain("exceeds");
  });

  it("rejects a body file that is not a regular file", async () => {
    const result = await extractBody(plain("--body-file", "/dev/null"), "/repo");
    expect(result.uninspectable).toContain("stdin");
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    const fifo = join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    const result2 = await extractBody(plain("--body-file", fifo), dir);
    expect(result2.uninspectable).toContain("not a regular file");
  });
});
describe("evaluatePrBodyGate", () => {
  it("passes when the body is complete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), FULL_BODY);
    const gate = await evaluatePrBodyGate(
      `gh pr create --body-file ${join(dir, "body.md")}`,
      "/repo",
    );
    expect(gate.block).toBe(false);
  });

  it("blocks and names the missing sections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), "## Summary\n\nx\n");
    const gate = await evaluatePrBodyGate(
      `gh pr create --body-file ${join(dir, "body.md")}`,
      "/repo",
    );
    expect(gate.block).toBe(true);
    expect(gate.reason).toContain("Evidence, Testing, Risk, How to revert, Merge Danger");
    expect(gate.reason).toContain(PR_BODY_TEMPLATE);
    expect(gate.reason).toContain(PR_BODY_EXCEPTION_ENV);
  });

  it("blocks when the body cannot be inspected", async () => {
    const gate = await evaluatePrBodyGate("gh pr create --fill", "/repo");
    expect(gate.block).toBe(true);
    expect(gate.reason).toContain("`--fill`");
  });

  it("blocks a create hidden inside bash -c", async () => {
    const gate = await evaluatePrBodyGate(`bash -c "gh pr create --body x"`, "/repo");
    expect(gate.block).toBe(true);
    expect(gate.reason).toContain("Summary");
  });

  it("honors the reason-bearing env bypass", async () => {
    process.env[PR_BODY_EXCEPTION_ENV] = "docs-only typo fix";
    try {
      const gate = await evaluatePrBodyGate("gh pr create --fill", "/repo");
      expect(gate.block).toBe(false);
    } finally {
      delete process.env[PR_BODY_EXCEPTION_ENV];
    }
  });

  it("passes non-create commands untouched", async () => {
    expect((await evaluatePrBodyGate("gh pr view 1", "/repo")).block).toBe(false);
    expect((await evaluatePrBodyGate("git push", "/repo")).block).toBe(false);
  });

  it("does not block prose that only mentions the command", async () => {
    expect(
      (
        await evaluatePrBodyGate(
          "git commit -m 'feat: block gh pr create when the body is thin'",
          "/repo",
        )
      ).block,
    ).toBe(false);
  });

  it("gates a create hidden inside bash -c", async () => {
    const result = await evaluatePrBodyGate("bash -c 'gh pr create --body x'", "/repo");
    expect(result.block).toBe(true);
  });

  it("bypasses with the exception env var even when the body is incomplete", async () => {
    process.env[PR_BODY_EXCEPTION_ENV] = "docs only, no template sections";
    try {
      const gate = await evaluatePrBodyGate("gh pr create --body 'nothing here'", "/repo");
      expect(gate.block).toBe(false);
    } finally {
      delete process.env[PR_BODY_EXCEPTION_ENV];
    }
  });
});

describe("pr-body-check tool_call handler", () => {
  function fireCall(command: string, cwd = "/repo") {
    const { handlers, pi } = fakePi();
    registerPrBodyCheck(pi, ghWithBody(FULL_BODY).runGh);
    const handler = handlers.get("tool_call");
    expect(handler).toBeDefined();
    return handler!(
      { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } },
      { cwd },
    );
  }

  it("blocks a gh pr create with an incomplete body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), "## Summary\n\nx\n");
    const result = (await fireCall(`gh pr create --body-file ${join(dir, "body.md")}`, dir)) as {
      block?: boolean;
      reason?: string;
    };
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("Evidence, Testing, Risk, How to revert, Merge Danger");
  });

  it("lets a complete create through", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-body-"));
    writeFileSync(join(dir, "body.md"), FULL_BODY);
    const result = await fireCall(`gh pr create --body-file ${join(dir, "body.md")}`, dir);
    expect(result).toBeUndefined();
  });

  it("ignores non-bash tools and non-create commands", async () => {
    const { handlers, pi } = fakePi();
    registerPrBodyCheck(pi, ghWithBody(FULL_BODY).runGh);
    const handler = handlers.get("tool_call")!;
    expect(
      await handler(
        { type: "tool_call", toolCallId: "c1", toolName: "read", input: {} },
        CTX,
      ),
    ).toBeUndefined();
    expect(
      await handler(
        { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "ls" } },
        CTX,
      ),
    ).toBeUndefined();
  });
});
