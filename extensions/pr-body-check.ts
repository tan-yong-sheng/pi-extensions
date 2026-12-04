// pr-body-check.ts — gate the six-section PR body
// template at `gh pr create`, and nudge after it.
//
// Why this exists: PR review bots (coderabbit, cubic, devin, gemini) decide
// whether to approve, request changes, or defer to a human. Without a stated
// door (one-way vs two-way) and blast radius, they guess — and guess
// conservatively, which costs human attention on every low-risk PR. The
// template below is the project's convention for stating both, but an audit
// of pi-extensions PRs #1-#291 found only 8 of 185 merged PRs (4.3%) met the
// full template; 177 did not. Nothing prompted the agent to write the sections
// at the moment the body was created.
//
// This hook has two surfaces. `tool_call` is the gate: before `gh pr create`
// runs, the body it would submit is inspected and the call is blocked when a
// required section is missing. `tool_result` stays advisory (ADR-0006): after
// a create succeeds it re-reads the live body and appends one bounded note,
// covering the cases the gate cannot see (an env bypass, a body gh generated,
// or a body a review bot rewrote). The gate never edits the body and never
// sets isError; a non-empty PI_PR_BODY_EXCEPTION env var is the reason-bearing
// bypass, matching PI_PR_SIZE_EXCEPTION in ADR-0002.
//
// Evidence basis: /tmp/soft-hook-research.md (2026-11-30). Headings are
// matched on a normalized form with a small alias set, and the
// `**Door:**` / `**Blast Radius:**` field pair counts as Merge Danger evidence
// even without a heading — formbricks found prose inference unreliable and
// moved to an explicit section, so this hook asks for the section rather than
// inferring it.

import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { bashExitCode, bashOutputText } from "./lib/bash-result.ts";
import { runGh } from "./lib/gh-runner.ts";
import { parsePrUrl } from "./lib/pr-snapshot.ts";
import { boundedText } from "./lib/output-limits.ts";
import { splitSegments, splitWords, type ShellWord } from "./lib/shell-tokenize.ts";
import { RTK_EXECUTORS, RTK_EXECUTOR_VALUE_FLAGS } from "./lib/rtk-command.ts";

/** Ceiling on the appended note. The note is a section list plus the template. */
const MAX_NOTE_CHARS = 1600;

/** `gh pr view` runs on a short leash: a slow network must not delay the create result. */
const GH_TIMEOUT_MS = 5000;

/** The six template sections, in the order the note lists them. */
export type PrBodySection =
  | "summary"
  | "evidence"
  | "testing"
  | "risk"
  | "howToRevert"
  | "mergeDanger";

export const SECTION_ORDER: readonly PrBodySection[] = [
  "summary",
  "evidence",
  "testing",
  "risk",
  "howToRevert",
  "mergeDanger",
];

const SECTION_LABELS: Record<PrBodySection, string> = {
  summary: "Summary",
  evidence: "Evidence",
  testing: "Testing",
  risk: "Risk",
  howToRevert: "How to revert",
  mergeDanger: "Merge Danger",
};

/** Headings that count as each section, normalized (lowercase, single-spaced,
 * trailing punctuation stripped). `testing`, `risk` and `howToRevert` are
 * their own sections now; the old catch-all aliases moved with them. */
const SECTION_ALIASES: Record<PrBodySection, readonly string[]> = {
  summary: ["summary", "overview"],
  evidence: ["evidence", "verification", "test results"],
  testing: ["testing", "test plan", "test coverage", "tests"],
  risk: ["risk", "risk assessment", "risk level"],
  howToRevert: [
    "how to revert",
    "revert",
    "revert plan",
    "rollback",
    "roll back",
    "undo changes",
  ],
  mergeDanger: ["merge danger", "merge risk", "blast radius"],
};

export interface GhResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type RunGh = (args: string[], cwd: string) => Promise<GhResult>;

/** Advisory `gh` runner on a short leash: a slow network must not delay the
 * create result. Binary resolution and PI_PR_GUARD_GH live in
 * lib/gh-runner.ts. */
export async function defaultRunGh(args: string[], cwd: string): Promise<GhResult> {
  const result = await runGh(args, cwd, {
    timeoutMs: GH_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
}

/** `gh pr create` prints the new PR's URL on stdout. */
export function prFromCreateOutput(output: string): { number: number; slug: string; host: string } | undefined {
  const parsed = parsePrUrl(output);
  if (!parsed) return undefined;
  return { slug: `${parsed.owner}/${parsed.repo}`, host: parsed.host, number: parsed.number };
}

/** The shell command a bash tool call ran, when the event carries one. */
export function bashCommand(event: {
  input?: unknown;
  toolCall?: { arguments?: unknown };
}): string | undefined {
  const input = event.input;
  if (input && typeof input === "object" && "command" in input) {
    const command = (input as { command?: unknown }).command;
    if (typeof command === "string" && command.trim()) return command;
  }
  const args = event.toolCall?.arguments;
  if (args && typeof args === "object" && "command" in args) {
    const command = (args as { command?: unknown }).command;
    if (typeof command === "string" && command.trim()) return command;
  }
  return undefined;
}

/** `gh pr create` — the only command this hook cares about. */
export function isPrCreate(command: string): boolean {
  return /\bgh\s+pr\s+create\b/.test(command);
}

/** Env var that bypasses the pre-create gate; the value is the reason. */
export const PR_BODY_EXCEPTION_ENV = "PI_PR_BODY_EXCEPTION";

/** `--body-file` larger than this is treated as uninspectable. */
const MAX_BODY_FILE_BYTES = 1024 * 1024;

/** Flags that make gh generate or fetch the body itself, so the text this
 * gate can see is not the text the PR gets. */
const GENERATED_BODY_FLAGS = new Set([
  "--fill",
  "--fill-first",
  "--fill-verbose",
  "--web",
  "--editor",
  "--template",
]);

/** Non-body flags that consume the next token as their value, so a value that
 * happens to look like a body flag is not misparsed. */
const VALUE_FLAGS = new Set([
  "--title",
  "--base",
  "--head",
  "--repo",
  "-R",
  "--assignee",
  "-a",
  "--reviewer",
  "-r",
  "--label",
  "-l",
  "--project",
  "--milestone",
]);

/** Commands that run the real command after their own flags. */
const PREFIX_COMMANDS = new Set([
  "sudo",
  "env",
  "command",
  "nice",
  "time",
  "nohup",
  "exec",
]);

/** The flags of those commands that consume the next word as a value, so
 * `sudo -u root gh pr create` still finds the create. */
const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "-h", "-r", "-t", "-U"],
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  nice: ["-n", "--adjustment"],
  time: ["-f", "--format", "-o", "--output"],
  exec: ["-a"],
};

/** The last path segment: `/usr/bin/gh` is still `gh`. */
function baseName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

/** A shell that takes its command from a `-c` flag. */
function isShell(word: string): boolean {
  return /^(?:ba|da|z|k|fi)?sh$/.test(baseName(word));
}

function prefixOptionAdvance(
  command: string,
  word: string,
  flag: string,
  values: string[],
): number {
  if (word.includes("=")) return 1;
  if (values.includes(flag)) return 2;
  if (command === "env" && word.startsWith("-") && !word.startsWith("--")) {
    const chars = word.slice(1);
    for (let i = 0; i < chars.length; i++) {
      if ("uCS".includes(chars[i] ?? "")) return i === chars.length - 1 ? 2 : 1;
    }
  }
  return 1;
}

/** Skip `VAR=value` assignments and prefix commands with their own flags. */
function skipPrefixes(words: ShellWord[]): number {
  let i = 0;
  for (;;) {
    while (i < words.length && isAssignment(words[i]?.text ?? "")) i++;
    const command = baseName(words[i]?.text ?? "");
    if (!PREFIX_COMMANDS.has(command)) return i;
    const values = PREFIX_VALUE_FLAGS[command] ?? [];
    i++;
    while (i < words.length) {
      const word = words[i]?.text ?? "";
      if (isAssignment(word)) {
        i++;
        continue;
      }
      if (!word.startsWith("-")) break;
      const eq = word.indexOf("=");
      const flag = eq > 0 ? word.slice(0, eq) : word;
      i += prefixOptionAdvance(command, word, flag, values);
    }
  }
}

/** env's `-S`/`--split-string` payload is re-parsed as the command line,
 * so it decides what actually runs. Walk the same prefix chain
 * skipPrefixes does, tracking the innermost prefix command — only env
 * has a split-string option (sudo's -S is --stdin) — and collect each
 * payload's text, whether the shell expands it, and the index of a
 * separate payload word so the caller can keep it out of the appended
 * tail when skipPrefixes did not consume it (short clusters like -iS). */
/** The `env -S` payload carried inline in one `-S=…`/`-iS=…` word, or
 * undefined when the `=` belongs to another option. A short `-S` keeps the
 * `=` in its payload, exactly as env's getopt hands it over, so `-S=gh pr`
 * splits to `=gh pr` and runs no `gh`. */
function envInlineSplitPayload(
  text: string,
  flag: string,
  eq: number,
  expands: boolean,
): { text: string; expands: boolean; wordIndex: number } | undefined {
  if (flag === "--split-string") {
    return { text: text.slice(eq + 1), expands, wordIndex: -1 };
  }
  if (!flag.startsWith("-") || flag.startsWith("--")) return undefined;
  const chars = flag.slice(1);
  for (let c = 0; c < chars.length; c++) {
    const ch = chars[c];
    if (ch === "i" || ch === "0" || ch === "v") continue;
    if (ch === "u" || ch === "C") return undefined;
    if (ch === "S") {
      return { text: chars.slice(c + 1) + text.slice(eq), expands, wordIndex: -1 };
    }
    return undefined;
  }
  return undefined;
}

function splitStringPayloads(words: ShellWord[]): {
  text: string;
  expands: boolean;
  wordIndex: number; // payload word index, or -1 when inline in the flag
}[] {
  const out: { text: string; expands: boolean; wordIndex: number }[] = [];
  let i = 0;
  let active = "";
  for (;;) {
    while (i < words.length && isAssignment(words[i]?.text ?? "")) i++;
    const command = baseName(words[i]?.text ?? "");
    if (!PREFIX_COMMANDS.has(command)) break;
    active = command;
    const values = PREFIX_VALUE_FLAGS[command] ?? [];
    i++;
    while (i < words.length) {
      const word = words[i];
      const text = word?.text ?? "";
      if (isAssignment(text)) {
        i++;
        continue;
      }
      if (!text.startsWith("-")) break;
      const eq = text.indexOf("=");
      const flag = eq > 0 ? text.slice(0, eq) : text;
      if (active === "env") {
        // Only `--split-string=<payload>` carries a payload inline: every
        // other env option that takes a value (`--chdir=/tmp`,
        // `--unset=FOO`) assigns that value to the option, so treating it
        // as a command line would splice the value in front of the real
        // command and hide a `gh pr create` behind it.
        const payload =
          eq > 0
            ? envInlineSplitPayload(text, flag, eq, word?.expands === true)
            : flag === "-S" || flag === "--split-string"
              ? words[i + 1] === undefined
                ? undefined
                : { text: words[i + 1]?.text ?? "", expands: words[i + 1]?.expands === true, wordIndex: i + 1 }
              : undefined;
        if (payload !== undefined) {
          out.push(payload);
        } else if (eq < 0 && !flag.startsWith("--") && flag.length > 2) {
          // Short-option cluster: scan letters until the first
          // value-taker; only an S before any u/C is split-string.
          const chars = flag.slice(1);
          for (let c = 0; c < chars.length; c++) {
            const ch = chars[c];
            if (ch === "i" || ch === "0" || ch === "v") continue;
            if (ch === "u" || ch === "C") break;
            if (ch === "S") {
              const attached = chars.slice(c + 1);
              if (attached !== "") {
                out.push({ text: attached, expands: word?.expands === true, wordIndex: -1 });
              } else if (words[i + 1] !== undefined) {
                out.push({
                  text: words[i + 1]?.text ?? "",
                  expands: words[i + 1]?.expands === true,
                  wordIndex: i + 1,
                });
              }
            }
            break; // unknown letter or handled S: the cluster is done
          }
        }
      }
      i += prefixOptionAdvance(active, text, flag, values);
    }
  }
  return out;
}

/**
 * Split an `env -S`/`--split-string` payload into the words env passes on.
 * env does not run a shell over the string: whitespace separates, quotes
 * group, and a backslash escapes — but `>`, `&`, `;` and `$` stay literal
 * text. {@link splitWords} would treat an unquoted `>` as a redirection and
 * drop the text after it, so the body check would inspect `--body before`
 * for a payload env really passes as `--body before>after`.
 */
function splitEnvS(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let open = false;
  const push = (): void => {
    if (open) out.push(cur);
    cur = "";
    open = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n") {
      push();
      continue;
    }
    open = true;
    if (ch === "'") {
      for (i++; i < text.length && text[i] !== "'"; i++) cur += text[i];
      continue;
    }
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\" && i + 1 < text.length && "\"$`\\".includes(text[i + 1])) {
          cur += text[i + 1];
          i++;
          continue;
        }
        cur += text[i];
      }
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += text[i + 1];
      i++;
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/** The command a shell's `-c` flag carries, if this segment is one. */
function shellScript(words: ShellWord[], start: number): string | undefined {
  for (let i = start + 1; i < words.length; i++) {
    const word = words[i]?.text ?? "";
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) return words[i + 1]?.text;
    if (!word.startsWith("-")) return undefined;
  }
  return undefined;
}

function createInSegment(
  words: ShellWord[],
  cwd: string,
): ParsedCreate | undefined {
  const i = skipPrefixes(words);
  const splitPayloads = splitStringPayloads(words);
  if (splitPayloads.some((p) => p.expands)) {
    // `env -S "$CMD" gh pr create` — the payload names the real command;
    // fail closed like an expanding command word.
    return { args: [], cwd };
  }
  if (splitPayloads.length > 0) {
    // env -S splits its payload into the command and its leading args;
    // operands after it are appended. Recurse on the joined word list so
    // `env -S 'gh pr' create --fill` is inspected like the real argv. A
    // payload word skipPrefixes did not consume (a cluster like -iS
    // leaves it at index i) must not be appended twice.
    const inner = splitPayloads.flatMap((p) =>
      // env -S does not run a shell over the payload, so `>` and friends
      // stay literal; splitWords would drop them as redirections.
      splitEnvS(p.text).map((text) => ({ text, expands: false })),
    );
    const unconsumed = new Set(
      splitPayloads.map((p) => p.wordIndex).filter((x) => x >= i),
    );
    const tail = words.filter((_, idx) => idx >= i && !unconsumed.has(idx));
    return createInSegment([...inner, ...tail], cwd);
  }
  if (baseName(words[i]?.text ?? "") === "rtk") {
    return createInRtk(words, i, cwd);
  }
  if (
    baseName(words[i]?.text ?? "") === "gh" &&
    words[i + 1]?.text === "pr" &&
    words[i + 2]?.text === "create"
  ) {
    return { args: words.slice(i + 3), cwd };
  }
  if (isShell(words[i]?.text ?? "")) {
    const script = shellScript(words, i);
    if (script !== undefined) return createInScript(script, cwd);
  }
  return undefined;
}

/**
 * `rtk` rewrites `gh pr create` before this gate runs, so the create hides
 * behind rtk's own subcommand syntax: proxy subcommands pass the named
 * tool's words straight through (`rtk gh pr create`), executor argv forms
 * run the words after their flags (`rtk bypass gh pr create`), and
 * `-c`/`--command` or `--shell` forms carry the command as one string.
 * The flag tables live in lib/rtk-command.ts so standalone consumers do
 * not have to load git-trunk-commit-guard.ts.
 */
function createInRtk(
  words: ShellWord[],
  i: number,
  cwd: string,
): ParsedCreate | undefined {
  let j = i + 1;
  // Global flags sit before the subcommand; help/version print and exit.
  while (j < words.length) {
    const t = words[j]?.text ?? "";
    if (t === "-h" || t === "--help" || t === "-V" || t === "--version") return undefined;
    if (!t.startsWith("-") || t === "-") break;
    j++;
  }
  const commandWord = words[j];
  const sub = baseName(commandWord?.text ?? "");
  if (j >= words.length || sub === "") return undefined;
  if (commandWord?.expands === true) {
    // A shell-expanded command word (`rtk "$TOOL" pr create`) cannot be
    // inspected; fail closed like an expanding `-c` payload.
    return { args: [], cwd };
  }
  if (!RTK_EXECUTORS.has(sub)) {
    // Proxy subcommand: the named tool is the command (`rtk gh pr create`).
    return createInSegment(words.slice(j), cwd);
  }
  j++;
  const valueFlags = RTK_EXECUTOR_VALUE_FLAGS[sub] ?? new Set<string>();
  let script: string | undefined;
  let scriptExpands = false;
  let shellJoined = false;
  for (; j < words.length; j++) {
    const word = words[j];
    const t = word?.text ?? "";
    if (t === "-h" || t === "--help") return undefined;
    if (t === "--") {
      j++;
      break;
    }
    if (!t.startsWith("-") || t === "-") break;
    const eq = t.indexOf("=");
    const name = eq > 0 ? t.slice(0, eq) : t;
    const inline = eq > 0 ? t.slice(eq + 1) : undefined;
    if (valueFlags.has(name)) {
      const value =
        inline !== undefined
          ? { text: inline, expands: word?.expands === true }
          : (() => {
              const next = words[j + 1];
              j++;
              return next === undefined ? undefined : { text: next.text, expands: next.expands === true };
            })();
      if (value === undefined) return undefined; // rtk rejects a missing value
      if (name === "-c" || name === "--command") {
        script = value.text;
        scriptExpands = value.expands;
      }
      if (name === "--shell") shellJoined = true;
      continue;
    }
    // --skip-env and unknown flags are boolean for rtk; skip them.
  }
  const rest = words.slice(j);
  if (script !== undefined) {
    // A payload the shell expands (`rtk run -c "$CMD"`) cannot be
    // inspected: fail closed by reporting a create with no body source.
    if (scriptExpands) return { args: [], cwd };
    return createInScript(script, cwd);
  }
  if (rest.length === 0) return undefined; // executor with no command: rtk errors
  if (shellJoined) {
    // `--shell` runs the remaining words joined as one command string.
    if (rest.some((w) => w?.expands === true)) return { args: [], cwd };
    return createInScript(rest.map((w) => w?.text ?? "").join(" "), cwd);
  }
  if (rest[0]?.expands === true) {
    // `rtk bypass "$TOOL" pr create` — the command word is expanded at run
    // time, so `createInSegment` cannot tell what runs; fail closed like
    // an expanding `-c` payload.
    return { args: [], cwd };
  }
  // `rtk bypass env "$TOOL" pr create` — the expansion sits behind a
  // prefix, so check the word createInSegment would land on.
  if (rest[skipPrefixes(rest)]?.expands === true) return { args: [], cwd };
  return createInSegment(rest, cwd);
}

/**
 * The directory an `env --chdir`/`-C` in a prefix chain sets, or undefined
 * when there is none or the target is not a plain path. Mirrors
 * skipPrefixes' traversal so it stays aligned with the command index
 * createInSegment lands on; a `--body-file` inside that command resolves
 * against this directory, not the session cwd.
 */
function prefixChdir(words: ShellWord[]): { dir?: string; unknown?: boolean } {
  const known = (w: ShellWord | undefined): string | undefined =>
    w !== undefined && w.expands !== true && !w.text.startsWith("~") ? w.text : undefined;
  let i = 0;
  let dir: string | undefined;
  let unknown = false;
  for (;;) {
    while (i < words.length && isAssignment(words[i]?.text ?? "")) i++;
    const command = baseName(words[i]?.text ?? "");
    if (!PREFIX_COMMANDS.has(command)) return { dir, unknown };
    const values = PREFIX_VALUE_FLAGS[command] ?? [];
    i++;
    while (i < words.length) {
      const word = words[i];
      const text = word?.text ?? "";
      if (isAssignment(text)) {
        i++;
        continue;
      }
      if (!text.startsWith("-")) break;
      const eq = text.indexOf("=");
      const flag = eq > 0 ? text.slice(0, eq) : text;
      if (command === "env") {
        let value: ShellWord | undefined;
        let takesNext = false;
        if (text === "--chdir" || text === "-C") {
          value = words[i + 1];
          takesNext = true;
        } else if (text.startsWith("--chdir=")) {
          value = { text: text.slice(8), expands: word?.expands === true };
        } else if (text.startsWith("-") && !text.startsWith("--")) {
          const chars = text.slice(1);
          for (let c = 0; c < chars.length; c++) {
            const ch = chars[c];
            if (ch === "C") {
              const attached = chars.slice(c + 1);
              takesNext = attached === "";
              value = takesNext
                ? words[i + 1]
                : { text: attached, expands: word?.expands === true };
              break;
            }
            if (ch === "u" || ch === "S") break;
          }
        }
        if (value !== undefined || takesNext) {
          const d = known(value);
          if (d === undefined) {
            // An opaque target stays unknown until an absolute -C pins it down.
            dir = undefined;
            unknown = true;
          } else if (isAbsolute(d)) {
            dir = d;
            unknown = false;
          } else if (!unknown) {
            // Relative dirs compose; on an unknown base they stay unknown.
            dir = dir === undefined ? d : `${dir}/${d}`;
          }
        }
      }
      i += prefixOptionAdvance(command, text, flag, values);
    }
  }
}

/**
 * Walk a command string, following `cd` so a `--body-file` inside a nested
 * shell resolves against the directory the create really runs in.
 */
function createInScript(script: string, cwd: string): ParsedCreate | undefined {
  let dir = cwd;
  for (const seg of splitSegments(script)) {
    const words = splitWords(seg);
    const i = skipPrefixes(words);
    if (words[i]?.text === "cd") {
      const targetWord = words[i + 1];
      const target = targetWord?.text;
      // Only a plain path is the directory the shell would use: a target it
      // expands (`cd "$(git rev-parse --show-toplevel)"`, `cd "$REPO"`) or a
      // tilde is unknown here, so keep the previous directory instead of
      // inventing one from text the shell never sees literally.
      const known =
        targetWord !== undefined &&
        !targetWord.expands &&
        !(target ?? "").startsWith("~");
      if (known && target !== undefined && target !== "" && target !== "-") {
        dir = isAbsolute(target) ? target : resolve(dir, target);
      }
      continue;
    }
    const chdir = prefixChdir(words);
    const segDir =
      chdir.dir === undefined
        ? dir
        : isAbsolute(chdir.dir)
          ? chdir.dir
          : resolve(dir, chdir.dir);
    const found = createInSegment(words, segDir);
    if (found === undefined) continue;
    // Preserve an unresolved cwd marker so extractBody can reject relative
    // body files while still inspecting literal bodies and absolute paths.
    return chdir.unknown ? { ...found, cwdUnknown: true } : found;
  }
  return undefined;
}

/** A parsed `gh pr create`: its arguments and the directory it runs in. */
export interface ParsedCreate {
  args: ShellWord[];
  cwd: string;
  cwdUnknown?: boolean;
}

/**
 * The first `gh pr create` invocation in a shell command, with `VAR=value`
 * assignments and prefix commands (`sudo`, `env`, `/usr/bin/`) skipped. A
 * `bash -c '...'`-style segment is parsed as the command it carries, so a
 * create hidden in a quoted string is still found. Returns undefined when the
 * command contains no create invocation.
 */
export function createArgs(
  command: string,
  cwd: string,
): ParsedCreate | undefined {
  return createInScript(command, cwd);
}

export interface PrBodySource {
  /** The body text the create would submit, when it can be inspected. */
  body?: string;
  /** Why the body cannot be inspected, when body is absent. */
  uninspectable?: string;
}

/** A word the shell expands at run time is not the text it will submit.
 * `splitWords` already decided this per quote context, so a literal
 * `$schema` inside single quotes stays a body instead of blocking. */
function expands(word: ShellWord | undefined): boolean {
  return word?.expands === true;
}

/**
 * Extract the PR body a `gh pr create` argv would submit. `--body`/`-b` and
 * `--body-file` are the only inspectable sources; everything else reports why
 * it cannot be checked rather than guessing.
 */
export async function extractBody(
  args: ShellWord[],
  cwd: string,
  cwdUnknown = false,
): Promise<PrBodySource> {
  let body: string | undefined;
  let bodyFile: string | undefined;
  let bodyFileExpands = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const tok = word?.text ?? "";
    if (tok === "--") break;
    const eq = tok.indexOf("=");
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const inline = eq > 0 ? tok.slice(eq + 1) : undefined;
    if (GENERATED_BODY_FLAGS.has(flag)) {
      return { uninspectable: `\`${flag}\` leaves the body to gh` };
    }
    // Skip a value flag's value so it cannot be misread as a body flag.
    if (VALUE_FLAGS.has(flag)) {
      if (inline === undefined) i++;
      continue;
    }
    // Glued shorthand: -b"text" or -b=text (pflag accepts both).
    const gluedShort = tok.startsWith("-b") && !tok.startsWith("--") && tok.length > 2;
    if (flag === "--body" || flag === "-b" || gluedShort) {
      const value =
        inline !== undefined
          ? { text: inline, expands: expands(word) }
          : gluedShort
            ? { text: tok.slice(2).replace(/^=/, ""), expands: expands(word) }
            : args[++i];
      if (value === undefined || value.text === "") {
        return { uninspectable: "`--body` has no value" };
      }
      if (value.expands) {
        return { uninspectable: "the `--body` value contains a command substitution" };
      }
      body = value.text;
      continue;
    }
    // `-F` is gh's shorthand for --body-file.
    const gluedFile = tok.startsWith("-F") && !tok.startsWith("--") && tok.length > 2;
    if (flag === "--body-file" || flag === "-F" || gluedFile) {
      const value =
        inline !== undefined
          ? { text: inline, expands: expands(word) }
          : gluedFile
            ? { text: tok.slice(2).replace(/^=/, ""), expands: expands(word) }
            : args[++i];
      if (value === undefined || value.text === "") {
        return { uninspectable: "\`--body-file\` has no value" };
      }
      bodyFile = value.text;
      bodyFileExpands = value.expands;
      continue;
    }
  }
  if (body !== undefined && bodyFile !== undefined) {
    return { uninspectable: "both \`--body\` and \`--body-file\` were given" };
  }
  if (bodyFile !== undefined) {
    if (bodyFile === "-" || bodyFile.startsWith("/dev/") || bodyFileExpands) {
      return { uninspectable: "\`--body-file\` reads stdin or a substitution" };
    }
    if (cwdUnknown && !isAbsolute(bodyFile)) {
      return { uninspectable: "`--body-file` uses a relative path with an unknown cwd" };
    }
    const abs = isAbsolute(bodyFile) ? bodyFile : resolve(cwd, bodyFile);
    let text: string;
    try {
      // Check the type and size before reading: a FIFO or socket would hang
      // the handler, and an oversized file must never be buffered whole.
      const info = await stat(abs);
      if (!info.isFile()) {
        return { uninspectable: `\`--body-file\` ${bodyFile} is not a regular file` };
      }
      if (info.size > MAX_BODY_FILE_BYTES) {
        return { uninspectable: `\`--body-file\` ${bodyFile} exceeds ${MAX_BODY_FILE_BYTES} bytes` };
      }
      // Read one byte past the limit so a file that grew since the stat is
      // still caught without loading it whole.
      const handle = await open(abs, "r");
      try {
        const buf = Buffer.alloc(MAX_BODY_FILE_BYTES + 1);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        if (bytesRead > MAX_BODY_FILE_BYTES) {
          return { uninspectable: `\`--body-file\` ${bodyFile} exceeds ${MAX_BODY_FILE_BYTES} bytes` };
        }
        text = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      return {
        uninspectable: `\`--body-file\` ${bodyFile} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return { body: text };
  }
  if (body !== undefined) return { body };
  return {
    uninspectable:
      "no \`--body\` or \`--body-file\`; the body would come from an editor or \`--fill\`",
  };
}

export interface PrBodyGate {
  block: boolean;
  reason?: string;
}

function blockReason(detail: string): string {
  return [
    `[pr-body-check] ${detail}`,
    "The PR body template needs these sections:",
    "",
    PR_BODY_TEMPLATE,
    "",
    `To bypass with a reason, set ${PR_BODY_EXCEPTION_ENV}=\"<why this PR is exempt>\".`,
  ].join("\n");
}

/**
 * Decide whether a `gh pr create` command may run. Pass-through cases return
 * {block:false}; every failure to verify the body blocks, because the point of
 * the gate is that the body exists before review bots read it.
 */
export async function evaluatePrBodyGate(
  command: string,
  cwd: string,
): Promise<PrBodyGate> {
  const exception = process.env[PR_BODY_EXCEPTION_ENV]?.trim();
  if (exception) return { block: false };
  const parsed = createArgs(command, cwd);
  if (parsed === undefined) {
    // No `gh pr create` invocation the tokenizer can see: nothing to gate.
    // Blocking on the command text alone would also block prose that merely
    // mentions the command (a commit message, a doc). A create hidden inside
    // `bash -c '...'` is caught by `createArgs`, which parses the nested
    // command and its `cd`.
    return { block: false };
  }
  const source = await extractBody(parsed.args, parsed.cwd, parsed.cwdUnknown);
  if (source.uninspectable !== undefined) {
    return { block: true, reason: blockReason(source.uninspectable) };
  }
  const missing = missingSections(source.body ?? "");
  if (missing.length === 0) return { block: false };
  const names = missing.map((section) => SECTION_LABELS[section]).join(", ");
  return {
    block: true,
    reason: blockReason(`the PR body is missing ${names}`),
  };
}

/** Lowercase, collapse whitespace, drop trailing `#`/`:` — the formbricks
 * normalization, so `## Merge Danger:` and `## merge danger` agree. */
export function normalizeHeading(text: string): string {
  return text.trim().replace(/^#{1,6}\s+/, "").replace(/\s+/g, " ").toLowerCase().replace(/[#:\s]+$/, "");
}

/** Markdown headings in a PR body, normalized. */
export function headingsOf(body: string): string[] {
  const headings: string[] = [];
  for (const line of body.split("\n")) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) headings.push(normalizeHeading(match[1]));
  }
  return headings;
}

/** True when the body carries the Door/Blast Radius field pair even without a
 * heading. Both markers are required: one alone is too weak a signal. */
export function hasDoorBlastRadiusPair(body: string): boolean {
  return /\*\*\s*door\s*:\*\*/i.test(body) && /\*\*\s*blast radius\s*:\*\*/i.test(body);
}

function hasSection(body: string, section: PrBodySection, headings: string[]): boolean {
  if (section === "mergeDanger" && hasDoorBlastRadiusPair(body)) return true;
  return SECTION_ALIASES[section].some((alias) => headings.includes(alias));
}

/** The template sections this body is missing, in template order. */
export function missingSections(body: string): PrBodySection[] {
  const headings = headingsOf(body);
  return SECTION_ORDER.filter((section) => !hasSection(body, section, headings));
}

/** The template the note asks the agent to follow. ASCII only because pi
 * output is read in terminals where ambiguous-width glyphs misalign. */
export const PR_BODY_TEMPLATE = [
  "## Summary",
  "",
  "<diagram, diff-sketch, or tree>",
  "",
  "## Evidence",
  "",
  "- **Before:** <screenshot/output/failing test run>",
  "  **After:** <screenshot/output/passing test run>",
  "",
  "## Testing",
  "",
  "<commit SHA, exact commands with expected output, what is covered and not covered>",
  "",
  "## Risk",
  "",
  "<Low | Medium | High, failure mode, how you would notice, what would raise it>",
  "",
  "## How to revert",
  "",
  "<fastest mitigation if this breaks prod>",
  "<state a revert will not undo: migrations, flags, rows, caches; or \"none\">",
  "<verify-after-revert check>",
  "",
  "## Merge Danger",
  "",
  "**Door:** <one-way or two-way>",
  "",
  "<optional: description>",
  "",
  "**Blast Radius:** <one-word description>",
  "",
  "<optional: potential ramifications of merge>",
].join("\n");

/** The advisory note appended to the `gh pr create` result. */
export function prBodyNote(prNumber: number, missing: readonly PrBodySection[], repo?: string): string {
  const names = missing.map((section) => SECTION_LABELS[section]).join(", ");
  const repoArg = repo ? ` --repo ${repo}` : "";
  return [
    `[pr-body-check] PR #${prNumber} is missing ${missing.length} template section${missing.length === 1 ? "" : "s"}: ${names}.`,
    "Add them per the template:",
    "",
    PR_BODY_TEMPLATE,
    "",
    `Before editing, re-read the current body (\`gh pr view${repoArg} ${prNumber} --json body\`) -`,
    "review bots may have changed it. Non-application repos may omit sections that",
    "do not apply; add the ones this PR warrants reviewer attention for.",
  ].join("\n");
}

/** Fetch the PR body. Returns undefined on any failure: a missing body must
 * never turn into a false "sections missing" note. */
async function fetchPrBody(
  prNumber: number,
  cwd: string,
  runGh: RunGh,
  repo?: string,
): Promise<string | undefined> {
  const args = ["pr", "view", String(prNumber), "--json", "body"];
  if (repo) args.push("--repo", repo);
  const result = await runGh(args, cwd);
  if (!result.ok) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as { body?: unknown };
    return typeof parsed.body === "string" ? parsed.body : undefined;
  } catch {
    return undefined;
  }
}

/** Register the hook. `runGh` is injectable so tests need no `gh` binary. */
export function registerPrBodyCheck(pi: ExtensionAPI, runGh: RunGh = defaultRunGh) {
  pi.on("tool_call", async (event, ctx) => {
    const command = bashCommand(event);
    if (!command) return;
    const gate = await evaluatePrBodyGate(command, ctx.cwd);
    if (gate.block) {
      return { block: true, reason: boundedText(gate.reason ?? "", MAX_NOTE_CHARS, "pr-body-check") };
    }
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!isBashToolResult(event)) return;
    const command = bashCommand(event);
    if (!command) return;
    const code = bashExitCode(event);
    if (event.isError || (code !== undefined && code !== 0)) return;
    if (!isPrCreate(command)) return;

    const created = prFromCreateOutput(bashOutputText(event));
    if (!created) return;

    // Always pass HOST/OWNER/REPO: a bare OWNER/REPO would be resolved against
    // GH_HOST when the create ran under `GH_HOST=ghe ...`.
    const repo = `${created.host}/${created.slug}`;
    const body = await fetchPrBody(created.number, ctx.cwd, runGh, repo);
    if (body === undefined) return;

    const missing = missingSections(body);
    if (missing.length === 0) return;

    return {
      content: [
        ...event.content,
        { type: "text", text: boundedText(prBodyNote(created.number, missing, repo), MAX_NOTE_CHARS, "pr-body-check") },
      ],
      // Appending to content without returning structuredContent would drop it.
      structuredContent: event.structuredContent,
    };
  });
}

export default function (pi: ExtensionAPI) {
  registerPrBodyCheck(pi);
}
