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
import type { ShellWord } from "./shell-tokenize.ts";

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
]);

/** The flags of those commands that consume the next word as a value. */
export const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "-h", "-r", "-t", "-U"],
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  nice: ["-n", "--adjustment"],
  time: ["-f", "--format", "-o", "--output"],
  exec: ["-a"],
};

/** The last path segment: `/usr/bin/gh` is still `gh`. */
export function baseName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** Whether a word is a `NAME=value` assignment. */
export function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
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
  if (values.includes(flag)) return 2;
  if (command === "env" && word.startsWith("-") && !word.startsWith("--")) {
    const chars = word.slice(1);
    for (let i = 0; i < chars.length; i++) {
      if ("uCS".includes(chars[i] ?? "")) return i === chars.length - 1 ? 2 : 1;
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
  if (text === "--chdir" || text === "-C") {
    return { value: words[i + 1] ?? { text: "", expands: false }, takesNext: true };
  }
  if (text.startsWith("--chdir=")) {
    return { value: { text: text.slice(8), expands }, takesNext: false };
  }
  if (text.startsWith("-") && !text.startsWith("--")) {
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
 * The `env` options at the head of a word list, and the words after them.
 * GNU env re-parses the first words of its split-string payload as its own
 * options, so `env -S '-i gh pr create'` clears the environment and runs
 * `gh pr create` — the `-i` is not an argument of `gh`.
 */
export function stripEnvOptions(words: ShellWord[]): {
  rest: ShellWord[];
  chdir: Chdir;
} {
  let i = 0;
  let dir: string | undefined;
  let unknown = false;
  for (; i < words.length; i++) {
    const word = words[i];
    const text = word?.text ?? "";
    if (!text.startsWith("-") || text === "-") break;
    if (text === "--") {
      i++;
      break;
    }
    const eq = text.indexOf("=");
    const flag = eq > 0 ? text.slice(0, eq) : text;
    if (flag === "-i" || flag === "--ignore-environment") continue;
    if (flag === "-0" || flag === "--null") continue;
    if (flag === "-v" || flag === "--debug") continue;
    if (flag === "-u" || flag === "--unset") {
      if (eq < 0) i++;
      continue;
    }
    if (flag === "-C" || flag === "--chdir") {
      const hit = envChdirValue(words, i, text, word?.expands === true);
      if (hit !== undefined) {
        const value = hit.value;
        const known =
          value.expands !== true && !value.text.startsWith("~") && value.text !== "";
        if (!known) {
          dir = undefined;
          unknown = true;
        } else if (isAbsolute(value.text)) {
          dir = value.text;
          unknown = false;
        } else if (!unknown) {
          dir = dir === undefined ? value.text : `${dir}/${value.text}`;
        }
        if (hit.takesNext) i++;
      }
      continue;
    }
    // Any other option env knows stays out of the command's arguments.
  }
  return { rest: words.slice(i), chdir: { dir, unknown } };
}

/**
 * Apply a resolved chdir to a cwd: an absolute directory replaces it, a
 * relative one resolves against it.
 */
export function applyChdir(cwd: string, chdir: Chdir): string {
  if (chdir.dir === undefined) return cwd;
  return isAbsolute(chdir.dir) ? chdir.dir : resolve(cwd, chdir.dir);
}
