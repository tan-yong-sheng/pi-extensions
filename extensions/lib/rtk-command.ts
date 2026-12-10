import { base } from "./shell-command-name.ts";

/**
 * `rtk` is a token-saving proxy the Pi `rtk` extension prepends to a
 * command before shell-aware parsers run (`rtk gh pr merge …`). Its proxy
 * subcommands pass the remaining tokens straight to the named tool, and
 * its executor subcommands run the command that follows them, so both must
 * unwrap here or a guarded command behind rtk is invisible. Internal
 * subcommands (`rewrite`, `init`, …) keep their own head and match
 * nothing; `-h`/`--help` and `-V`/`--version` print and exit.
 */
export const RTK_EXECUTORS = new Set(["err", "summary", "test", "run", "bypass", "proxy"]);

/** Executor subcommand flags that consume a following value token. */
export const RTK_EXECUTOR_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  err: new Set(["--shell"]),
  summary: new Set(["--shell"]),
  test: new Set(["--shell"]),
  run: new Set(["-c", "--command", "--shell"]),
  // bypass/proxy take only --skip-env; `--shell` is not a value flag there,
  // so it is skipped like any unknown flag and the argv after it is scanned.
};

export function expandRtk(toks: string[]): { tokens: string[] } | { scan: string } | null {
  let i = 1;
  // Global flags sit before the subcommand.
  while (i < toks.length) {
    const t = toks[i];
    if (t === "-h" || t === "--help" || t === "-V" || t === "--version") return null;
    if (t.startsWith("-") && t !== "-") {
      i++;
      continue;
    }
    break;
  }
  if (i >= toks.length) return { tokens: [] };
  const sub = base(toks[i]);
  if (!RTK_EXECUTORS.has(sub)) return { tokens: toks.slice(i) };
  i++;
  const valueFlags = RTK_EXECUTOR_VALUE_FLAGS[sub] ?? new Set<string>();
  let command: string | undefined;
  let shellString = false;
  while (i < toks.length) {
    const t = toks[i];
    if (t === "-h" || t === "--help") return null;
    if (t === "--") {
      i++;
      break;
    }
    if (!t.startsWith("-") || t === "-") break;
    const eq = t.indexOf("=");
    const name = eq === -1 ? t : t.slice(0, eq);
    const inline = eq === -1 ? undefined : t.slice(eq + 1);
    if (valueFlags.has(name)) {
      const value = inline ?? toks[i + 1];
      if (value === undefined) return null;
      if (name === "-c" || name === "--command") command = value;
      if (name === "--shell") shellString = true;
      i += inline === undefined ? 2 : 1;
      continue;
    }
    i++;
  }
  const rest = toks.slice(i);
  if (command !== undefined) return { scan: command };
  if (rest.length === 0) return { tokens: [] };
  // `--shell <sh>` runs the remainder as one command string. Without it
  // rtk executes argv directly, so a lone quoted string is a program
  // name with spaces, not shell syntax, and must not be rescanned.
  if (shellString) return { scan: rest.join(" ") };
  return { tokens: rest };
}
