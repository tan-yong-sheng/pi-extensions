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
 * `rtk` runs the command after its subcommand, and the value-taking flags
 * of both consume a word.
 */

/** Prefix commands that run the command after their own options. */
const PREFIX_COMMANDS = new Set([
  "sudo",
  "doas",
  "env",
  "nice",
  "ionice",
  "stdbuf",
  "setsid",
  "command",
  "builtin",
  "nohup",
  "time",
  "exec",
]);

/** The flags of those commands that consume the next word as a value. */
const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  sudo: ["-u", "--user", "-g", "--group", "-p", "--prompt", "-C", "-h", "-r", "-t", "-U"],
  env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
  nice: ["-n", "--adjustment"],
  time: ["-f", "--format", "-o", "--output"],
  exec: ["-a"],
};

/** rtk's executor subcommands: each runs the command after it. */
const RTK_EXECUTORS = new Set(["err", "summary", "test", "run", "bypass", "proxy"]);

/** rtk executor flags that consume a following value word. */
const RTK_VALUE_FLAGS: Record<string, string[]> = {
  err: ["--shell"],
  summary: ["--shell"],
  test: ["--shell"],
  run: ["-c", "--command", "--shell"],
};

/** The last path segment: `/usr/bin/bash` is still `bash`. */
function base(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

/** True for a `NAME=value` assignment word, which never names a command. */
function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}

/** A redirection operator, and the word it redirects to, are not a command. */
function isRedirect(word: string): boolean {
  return /^[0-9]*(?:>>|<|>|<>|&>|&>>)/.test(word);
}

/**
 * The command that reads a here-document body, or "" when the words name
 * none. `words` are the words of the command the redirection attaches to.
 */
export function consumerCommandWord(words: string[]): string {
  let i = 0;
  while (i < words.length) {
    const word = words[i] ?? "";
    if (isAssignment(word)) {
      i++;
      continue;
    }
    if (isRedirect(word)) {
      // `>out.txt` carries its target in the same word; `> out.txt` in the
      // next one.
      const target = /^[0-9]*(?:>>|<|>|<>|&>|&>>)(.*)$/.exec(word);
      i += target !== null && target[1].length === 0 ? 2 : 1;
      continue;
    }
    const name = base(word);
    if (name === "rtk") {
      const rtk = rtkConsumer(words, i);
      if (rtk !== undefined) return rtk;
      i = rtkWordEnd(words, i);
      continue;
    }
    if (PREFIX_COMMANDS.has(name)) {
      i = skipPrefix(words, i, name);
      continue;
    }
    return name;
  }
  return "";
}

/**
 * The command an `rtk` wrapper runs, or undefined when it names none. An
 * executor subcommand runs the command after it; a proxy subcommand names
 * the tool itself (`rtk bash` runs bash).
 */
function rtkConsumer(words: string[], i: number): string | undefined {
  let j = i + 1;
  while (j < words.length) {
    const word = words[j] ?? "";
    if (!word.startsWith("-") || word === "-") break;
    j++;
  }
  if (j >= words.length) return undefined;
  const sub = base(words[j] ?? "");
  if (!RTK_EXECUTORS.has(sub)) return sub; // proxy: the tool is the command
  const values = RTK_VALUE_FLAGS[sub] ?? [];
  let k = j + 1;
  while (k < words.length) {
    const word = words[k] ?? "";
    if (word === "--") {
      k++;
      break;
    }
    if (!word.startsWith("-") || word === "-") break;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (word.includes("=")) {
      k++;
      continue;
    }
    if (values.includes(flag)) {
      k += 2;
      continue;
    }
    k++;
  }
  const word = words[k];
  return word === undefined ? undefined : base(word);
}

/** The index of the first word after the rtk wrapper at `i`. */
function rtkWordEnd(words: string[], i: number): number {
  let j = i + 1;
  while (j < words.length) {
    const word = words[j] ?? "";
    if (!word.startsWith("-") || word === "-") break;
    j++;
  }
  if (j >= words.length) return j;
  const sub = base(words[j] ?? "");
  j++;
  if (!RTK_EXECUTORS.has(sub)) return j;
  const values = RTK_VALUE_FLAGS[sub] ?? [];
  while (j < words.length) {
    const word = words[j] ?? "";
    if (word === "--") return j + 1;
    if (!word.startsWith("-") || word === "-") break;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (word.includes("=")) {
      j++;
      continue;
    }
    if (values.includes(flag)) {
      j += 2;
      continue;
    }
    j++;
  }
  return j;
}

/** The index of the first word after the prefix command at `i`. */
function skipPrefix(words: string[], i: number, name: string): number {
  const values = PREFIX_VALUE_FLAGS[name] ?? [];
  let j = i + 1;
  while (j < words.length) {
    const word = words[j] ?? "";
    if (isAssignment(word)) {
      j++;
      continue;
    }
    if (!word.startsWith("-") || word === "-") break;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (word.includes("=")) {
      j++;
      continue;
    }
    if (values.includes(flag)) {
      j += 2;
      continue;
    }
    j++;
  }
  return j;
}

/** The index of the first word after the rtk wrapper at `i`. */
function skipRtk(words: string[], i: number): number {
  let j = i + 1;
  // Global flags sit before the subcommand.
  while (j < words.length) {
    const word = words[j] ?? "";
    if (!word.startsWith("-") || word === "-") break;
    j++;
  }
  if (j >= words.length) return j;
  const sub = base(words[j] ?? "");
  j++;
  if (!RTK_EXECUTORS.has(sub)) {
    // A proxy subcommand names the tool (`rtk gh pr create`); the tool is
    // not a stdin interpreter, but its own arguments may be.
    return j;
  }
  const values = RTK_VALUE_FLAGS[sub] ?? [];
  while (j < words.length) {
    const word = words[j] ?? "";
    if (word === "--") return j + 1;
    if (!word.startsWith("-") || word === "-") break;
    const eq = word.indexOf("=");
    const flag = eq > 0 ? word.slice(0, eq) : word;
    if (word.includes("=")) {
      j++;
      continue;
    }
    if (values.includes(flag)) {
      j += 2;
      continue;
    }
    j++;
  }
  return j;
}
