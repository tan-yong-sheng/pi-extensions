/**
 * How a command's prefix chain sets the directory it runs in.
 *
 * Two shells of syntax are involved: the shell's own prefix commands
 * (`sudo`, `env`, `nice`, `time`, `exec`, `command`, ...) and GNU `env`'s
 * options. `env -C` is the only one that moves the working directory, and
 * it does so once per `env` invocation: within one invocation only the LAST
 * `-C` applies, resolved against the directory that invocation inherits.
 * Composition happens only across NESTED invocations (`env -C a env -C b`
 * runs in `<base>/a/b`).
 */

import { isAbsolute, resolve } from "node:path";
import { baseName, isAssignment } from "./shell-command-name.ts";
import type { ShellWord } from "./shell-tokenize.ts";

/**
 * The last path segment of a word (`/usr/bin/gh` is still `gh`) and whether
 * a word is a `NAME=value` assignment.
 *
 * Re-exported from `shell-command-name.ts`, which owns both answers: the
 * same two questions are asked by the git guards, and one owner keeps them
 * from drifting apart.
 */
export { baseName, isAssignment };

/** Commands that run another command as a prefix, with their own options. */
export const PREFIX_COMMANDS = new Set([
  "sudo",
  "doas",
  "env",
  "nice",
  "ionice",
  "stdbuf",
  "chrt",
  "taskset",
  "setsid",
  "command",
  "builtin",
  "nohup",
  "exec",
  "time",
]);

/** The flags of those commands that consume the next word as a value. */
export const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "-h", "-r", "-t", "-U"],
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  nice: ["-n", "--adjustment"],
  time: ["-f", "--format", "-o", "--output"],
  exec: ["-a"],
  taskset: ["-c", "--cpu-list"],
  chrt: ["-T", "--sched-runtime", "-P", "--sched-period", "-D", "--sched-deadline"],
};

/**
 * Short-option letters that take a value inside a cluster, per command. The
 * first such letter ends the cluster's flag run: the rest of the word (or
 * the next word when it is last) is its value.
 */
const SHORT_VALUE_LETTERS: Record<string, string> = {
  env: "uCS",
  taskset: "c",
  chrt: "TPD",
};

/**
 * env's long options that consume a following word as their value. GNU
 * getopt_long also accepts any unambiguous prefix, so `--ch` is `--chdir`.
 */
const ENV_LONG_VALUE_OPTS = ["unset", "chdir", "split-string"];

/**
 * Long options that consume a following word as their value, per prefix
 * command, for the slot wrappers whose operand count depends on it.
 */
const PREFIX_LONG_VALUE_OPTS: Record<string, string[]> = {
  env: ENV_LONG_VALUE_OPTS,
  taskset: ["cpu-list"],
  chrt: ["sched-runtime", "sched-period", "sched-deadline"],
};

/**
 * The canonical long option `name` abbreviates for `command`, when it names
 * a value-taking option. getopt_long accepts any unambiguous prefix; flag
 * options and ambiguous prefixes resolve to undefined.
 */
export function prefixLongValueOpt(
  command: string,
  name: string,
): string | undefined {
  const opts = PREFIX_LONG_VALUE_OPTS[command];
  if (opts === undefined) return undefined;
  if (opts.includes(name)) return name;
  const matches = opts.filter((o) => o.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/** env's long-option resolver, kept for the env -S reparse path. */
export function envLongValueOpt(
  name: string,
): "unset" | "chdir" | "split-string" | undefined {
  const opt = prefixLongValueOpt("env", name);
  return opt === undefined ? undefined : (opt as "unset" | "chdir" | "split-string");
}

/**
 * Positional operands a slot wrapper takes between its options and the
 * command it runs: `taskset`'s CPU mask and `chrt`'s priority. taskset's
 * `-c`/`--cpu-list` moves the selector into an option value, so it drops
 * the operand (see {@link prefixOperands}).
 */
const PREFIX_OPERANDS: Record<string, number> = {
  taskset: 1,
  chrt: 1,
};

/**
 * Whether a taskset option word carries `-c`/`--cpu-list`, including a
 * cluster (`-ac`, `-pc`) or an attached value (`-c0`). Only `a`, `p`, `h`
 * and `V` are taskset's other short flags, so the first `c` in a cluster is
 * always the cpu-list option.
 */
export function tasksetCpuList(text: string): boolean {
  const eq = text.indexOf("=");
  const flag = eq > 0 ? text.slice(0, eq) : text;
  if (flag.startsWith("--")) {
    return prefixLongValueOpt("taskset", flag.slice(2)) === "cpu-list";
  }
  if (!flag.startsWith("-")) return false;
  for (const ch of flag.slice(1)) {
    if (ch === "c") return true;
    if (ch !== "a" && ch !== "p" && ch !== "h" && ch !== "V") break;
  }
  return false;
}

/**
 * The positional operands to skip after a prefix command's options before
 * the command it runs. taskset drops its mask operand when `-c` supplies
 * the selector as an option value instead.
 */
export function prefixOperands(command: string, optionTexts: string[]): number {
  const base = PREFIX_OPERANDS[command] ?? 0;
  if (command === "taskset" && optionTexts.some(tasksetCpuList)) return 0;
  return base;
}

/**
 * How far the option `word` advances the word list: 1 for a flag, 2 when it
 * consumes the next word as its value.
 */
export function prefixOptionAdvance(
  command: string,
  word: string,
  flag: string,
  values: string[],
): number {
  if (word.includes("=")) return 1;
  if (flag.startsWith("--") && prefixLongValueOpt(command, flag.slice(2)) !== undefined) {
    // A `--chdir`/`--cpu-list`/... abbreviation still consumes the next word
    // as its value.
    return 2;
  }
  if (values.includes(flag)) return 2;
  if (word.startsWith("-") && !word.startsWith("--")) {
    const letters = SHORT_VALUE_LETTERS[command] ?? "";
    const chars = word.slice(1);
    for (let i = 0; i < chars.length; i++) {
      if (letters.includes(chars[i] ?? "")) {
        return i === chars.length - 1 ? 2 : 1;
      }
    }
  }
  return 1;
}

/** The directory a prefix chain runs in, and whether it could be resolved. */
export interface Chdir {
  /** The directory, relative to the caller's cwd unless it is absolute. */
  dir?: string;
  /** True when a target was opaque, so the real directory is unknown. */
  unknown?: boolean;
}

/**
 * The `env -C`/`--chdir` value in one `env` option word, or undefined when
 * the word carries none. A short cluster (`-uC`, `-Cu`) carries the value
 * attached; a bare `-C` takes the next word.
 */
function envChdirValue(
  words: ShellWord[],
  i: number,
  text: string,
  expands: boolean,
): { value: ShellWord; takesNext: boolean } | undefined {
  if (text.startsWith("--")) {
    // `--chdir` and its unambiguous abbreviations (`--ch`, ...) take the
    // value attached with `=` or in the next word.
    const eq = text.indexOf("=");
    const name = eq > 0 ? text.slice(2, eq) : text.slice(2);
    if (envLongValueOpt(name) !== "chdir") return undefined;
    return eq > 0
      ? { value: { text: text.slice(eq + 1), expands }, takesNext: false }
      : { value: words[i + 1] ?? { text: "", expands: false }, takesNext: true };
  }
  if (text.startsWith("-")) {
    const chars = text.slice(1);
    for (let c = 0; c < chars.length; c++) {
      const ch = chars[c];
      if (ch === "C") {
        const attached = chars.slice(c + 1);
        return attached === ""
          ? { value: words[i + 1] ?? { text: "", expands: false }, takesNext: true }
          : { value: { text: attached, expands }, takesNext: false };
      }
      if (ch === "u" || ch === "S") break;
    }
  }
  return undefined;
}

/**
 * The directory an `env --chdir`/`-C` in a prefix chain sets, and whether it
 * could be resolved. Mirrors skipPrefixes' traversal so it stays aligned
 * with the command index the create lands on.
 *
 * Only the last `-C` of one `env` invocation applies (GNU env resolves one
 * chdir), and a relative value resolves against the directory that
 * invocation inherits. A nested `env` invocation composes with the one
 * before it.
 */
export function prefixChdir(words: ShellWord[]): Chdir {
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
    // The directory this invocation inherits, and the last -C it carries.
    const base = dir;
    let last: string | undefined;
    let lastUnknown = false;
    let sawChdir = false;
    const optionTexts: string[] = [];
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
      optionTexts.push(text);
      if (command === "env") {
        const hit = envChdirValue(words, i, text, word?.expands === true);
        if (hit !== undefined) {
          sawChdir = true;
          const d = known(hit.value);
          if (d === undefined || d === "") {
            last = undefined;
            lastUnknown = true;
          } else {
            last = d;
            lastUnknown = false;
          }
        }
      }
      i += prefixOptionAdvance(command, text, flag, values);
    }
    // Slot wrappers (taskset's mask, chrt's priority) take positional
    // operands between their options and the command they run.
    i += prefixOperands(command, optionTexts);
    if (command === "env" && sawChdir) {
      // One chdir per invocation: the last -C wins, resolved against the
      // directory this invocation inherited.
      if (lastUnknown) {
        dir = undefined;
        unknown = true;
      } else if (last !== undefined) {
        if (isAbsolute(last)) {
          dir = last;
          unknown = false;
        } else if (!unknown) {
          dir = base === undefined ? last : `${base}/${last}`;
        }
      }
    }
  }
}

/**
 * Split an `env -S`/`--split-string` payload into the words env passes on.
 * env does not run a shell over the string: whitespace separates, quotes
 * group, and a backslash escapes — but `>`, `&`, `;` and `$` stay literal
 * text.
 *
 * env's own escapes differ from the shell's: unquoted `\_` separates two
 * words, `\c` ends the payload, and inside double quotes `\_` becomes a
 * space (single quotes keep it literal). Both separators are handled so a
 * create hidden behind `gh\_pr\_create` or after `\c` is still found.
 */
export function splitEnvS(text: string): string[] {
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
        if (text[i] === "\\" && i + 1 < text.length) {
          const next = text[i + 1];
          if (next === "_") {
            // env turns `\_` into a space inside double quotes.
            cur += " ";
            i++;
            continue;
          }
          if ("\"$`\\".includes(next)) {
            cur += next;
            i++;
            continue;
          }
        }
        cur += text[i];
      }
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === "_") {
        // env's argument separator: `gh\_pr` is two words, `gh` and `pr`.
        push();
        i++;
        continue;
      }
      if (next === "c") break; // env's end-of-payload marker
      cur += next;
      i++;
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/**
 * The `env` options at the head of a word list, and the words after them.
 * GNU env re-parses the first words of its split-string payload as its own
 * options, so `env -S '-i gh pr create'` clears the environment and runs
 * `gh pr create` — the `-i` is not an argument of `gh`.
 *
 * Options are parsed the way env's getopt does: short options cluster
 * letter-by-letter and the first of `u`/`C`/`S` takes the rest of the
 * cluster (or the next word) as its value; long options take `=value` or a
 * following word for the value-taking ones; `--` ends the options. A `-S`
 * payload is re-split and re-parsed in place, so a nested `env -S` inside a
 * payload is honored too. Only the last `-C` of one invocation applies.
 */
export function stripEnvOptions(words: ShellWord[]): {
  rest: ShellWord[];
  chdir: Chdir;
} {
  // env re-splits each `-S` payload and re-parses it in place, so the word
  // stream is a queue: an `-S` value is split and pushed back at the front.
  const queue = [...words];
  // Only the last -C of one invocation applies; it is resolved against the
  // directory the invocation inherits, so earlier -C values are discarded.
  let lastChdir: ShellWord | undefined;
  let lastChdirUnknown = false;
  const recordChdir = (value: ShellWord | undefined): void => {
    lastChdir = value;
    lastChdirUnknown =
      value === undefined ||
      value.expands === true ||
      value.text === "" ||
      value.text.startsWith("~");
  };
  const unshiftPayload = (value: string | undefined): void => {
    if (value === undefined) return;
    queue.unshift(...splitEnvS(value).map((t) => ({ text: t, expands: false })));
  };
  for (;;) {
    const word = queue.shift();
    const text = word?.text ?? "";
    if (word === undefined || !text.startsWith("-") || text === "-") {
      if (word !== undefined) queue.unshift(word);
      break;
    }
    if (text === "--") {
      // `--` itself is consumed; everything after it is an operand.
      break;
    }
    const eq = text.indexOf("=");
    const flag = eq > 0 ? text.slice(0, eq) : text;
    if (flag.startsWith("--")) {
      const opt = envLongValueOpt(flag.slice(2));
      if (opt !== undefined) {
        const value: ShellWord | undefined =
          eq > 0
            ? { text: text.slice(eq + 1), expands: word?.expands === true }
            : queue.shift();
        if (opt === "chdir") {
          recordChdir(value);
        } else if (opt === "split-string") {
          unshiftPayload(value?.text);
        }
        continue;
      }
      // Flag option, `=value` signal option, or an option env rejects:
      // none consumes a following word, so keep scanning for the command.
      continue;
    }
    // Short-option cluster: scan letters; i/0/v are flags, u/C/S take the
    // rest of the cluster (or the next word) as their value.
    const chars = text.slice(1);
    for (let c = 0; c < chars.length; c++) {
      const ch = chars[c];
      if (ch === "i" || ch === "0" || ch === "v") continue;
      if (ch === "u" || ch === "C" || ch === "S") {
        const attached = chars.slice(c + 1);
        const value: ShellWord | undefined =
          attached === ""
            ? queue.shift()
            : { text: attached, expands: word?.expands === true };
        if (ch === "C") {
          recordChdir(value);
        } else if (ch === "S") {
          unshiftPayload(value?.text);
        }
        break;
      }
      // Unknown short letter: env rejects it; stop scanning this word.
      break;
    }
  }
  // Resolve the last -C: applyChdir later pins an absolute path down or
  // resolves a relative one against the inherited directory.
  const dir = lastChdirUnknown ? undefined : lastChdir?.text;
  const unknown = lastChdirUnknown;
  return { rest: queue, chdir: { dir, unknown } };
}

/**
 * Apply a resolved chdir to a cwd: an absolute directory replaces it, a
 * relative one resolves against it.
 */
export function applyChdir(cwd: string, chdir: Chdir): string {
  if (chdir.dir === undefined) return cwd;
  return isAbsolute(chdir.dir) ? chdir.dir : resolve(cwd, chdir.dir);
}
