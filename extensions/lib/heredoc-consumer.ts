/**
 * Which command consumes a here-document's body.
 *
 * A here-document body is data for `cat > out.txt <<EOF` and a program for
 * `bash <<EOF`. The reader is not always the first word of the command:
 * prefixes hide it. `sudo bash <<EOF` and `rtk bypass bash <<EOF` both
 * feed the body to bash, so the body is commands bash runs, not inert text.
 *
 * The rules are bash's, and they are the same ones the prefix unwrapping
 * uses elsewhere: a prefix command runs the command after its own options,
 * `env -S` re-parses its payload as the command line, `rtk` runs the
 * command after its subcommand (or the script its `-c`/`--shell` payload
 * names), and the value-taking flags of both consume a word. The wrapper
 * tables and option walkers are shared with `env-chdir.ts`/`rtk-command.ts`
 * so a form one parser accepts is a form every parser accepts.
 */

import {
  PREFIX_COMMANDS,
  PREFIX_VALUE_FLAGS,
  baseName,
  isAssignment,
  prefixOperands,
  prefixOptionAdvance,
  stripEnvOptions,
} from "./env-chdir.ts";
import { RTK_EXECUTORS, RTK_EXECUTOR_VALUE_FLAGS } from "./rtk-command.ts";
import { splitSegments, splitWords, type ShellWord } from "./shell-tokenize.ts";

/**
 * Value-taking flags the shared prefix table does not carry yet: doas's
 * `-u`/`-a`/`-C` and ionice's class/pid options. Kept local because the
 * shared table lives in env-chdir.ts, which owns the chdir use case.
 */
const EXTRA_VALUE_FLAGS: Record<string, string[]> = {
  doas: ["-u", "-a", "-C"],
  ionice: ["-c", "--class", "-n", "--classdata", "--class-data", "-p", "--pid"],
};

/** rtk flags that print and exit: the wrapper runs nothing. */
const RTK_INERT_FLAGS = new Set(["-h", "--help", "-V", "--version"]);

/**
 * The command that reads a here-document body, or "" when the words name
 * none. `words` are the decoded words of the command the redirection
 * attaches to (see `splitWords`); redirections are already gone.
 */
export function consumerCommandWord(words: ShellWord[]): string {
  let ws = words;
  let i = 0;
  for (;;) {
    const word = ws[i];
    if (word === undefined) return "";
    const text = word.text;
    if (isAssignment(text)) {
      i++;
      continue;
    }
    const name = baseName(text);
    if (name === "rtk") return rtkConsumer(ws, i);
    if (name === "env") {
      // env re-splits each -S payload and re-parses it in place, so the
      // command it runs is whatever stripEnvOptions leaves after the
      // options — assignments and further wrappers included.
      ws = stripEnvOptions(ws.slice(i + 1)).rest;
      i = 0;
      continue;
    }
    if (PREFIX_COMMANDS.has(name)) {
      i = skipPrefix(ws, i, name);
      continue;
    }
    return name;
  }
}

/**
 * The command an `rtk` wrapper runs, or "" when it runs nothing (help,
 * version, a missing payload).
 */
function rtkConsumer(words: ShellWord[], i: number): string {
  let j = i + 1;
  // Global flags sit before the subcommand.
  while (j < words.length) {
    const text = words[j]?.text ?? "";
    if (RTK_INERT_FLAGS.has(text)) return "";
    if (!text.startsWith("-") || text === "-") break;
    j++;
  }
  if (j >= words.length) return "";
  const sub = baseName(words[j]?.text ?? "");
  if (!RTK_EXECUTORS.has(sub)) {
    // A proxy subcommand runs the named tool with the rest as argv
    // (`rtk sudo bash` still feeds bash), so the tool slot is itself a
    // command line to classify.
    return consumerCommandWord(words.slice(j));
  }
  j++;
  const valueFlags = RTK_EXECUTOR_VALUE_FLAGS[sub] ?? new Set<string>();
  while (j < words.length) {
    const text = words[j]?.text ?? "";
    if (text === "-h" || text === "--help") return "";
    if (text === "--") {
      j++;
      break;
    }
    if (!text.startsWith("-") || text === "-") break;
    const eq = text.indexOf("=");
    const flag = eq > 0 ? text.slice(0, eq) : text;
    if (valueFlags.has(flag)) {
      const inline = eq > 0 ? text.slice(eq + 1) : undefined;
      const value = inline ?? words[j + 1]?.text;
      j += inline === undefined ? 2 : 1;
      if (value === undefined) return "";
      if (flag === "-c" || flag === "--command") {
        // The payload is one shell command string: rtk hands the
        // here-document to the shell running it, and the payload's first
        // command is the one that inherits that stdin.
        return payloadConsumer(value);
      }
      if (flag === "--shell") {
        // --shell makes the rest of argv one command string.
        return payloadConsumer(words.slice(j).map((w) => w.text).join(" "));
      }
      continue;
    }
    j++;
  }
  // Plain argv: rtk executes it directly, so the first word is the
  // command — possibly itself a wrapper (`rtk run sudo bash`).
  return consumerCommandWord(words.slice(j));
}

/**
 * The stdin consumer of an rtk `-c`/`--command`/`--shell` payload: the
 * payload is a shell command string run with the here-document on stdin,
 * so the first segment's reader is the command that sees the body.
 */
function payloadConsumer(payload: string): string {
  const first = splitSegments(payload)[0] ?? "";
  return consumerCommandWord(splitWords(first));
}

/** The index of the first word after the prefix command at `i`. */
function skipPrefix(words: ShellWord[], i: number, name: string): number {
  const values = EXTRA_VALUE_FLAGS[name] ?? PREFIX_VALUE_FLAGS[name] ?? [];
  const optionTexts: string[] = [];
  let j = i + 1;
  while (j < words.length) {
    const text = words[j]?.text ?? "";
    if (isAssignment(text)) {
      j++;
      continue;
    }
    if (!text.startsWith("-") || text === "-") break;
    const eq = text.indexOf("=");
    const flag = eq > 0 ? text.slice(0, eq) : text;
    optionTexts.push(text);
    j += prefixOptionAdvance(name, text, flag, values);
  }
  // Slot wrappers (taskset's mask, chrt's priority) take positional
  // operands between their options and the command they run.
  return j + prefixOperands(name, optionTexts);
}
