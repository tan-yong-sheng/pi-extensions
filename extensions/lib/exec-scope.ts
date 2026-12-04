/**
 * Whether an `exec` token ends the shell being scanned, and the `execfail`
 * state that decides it. Shared by the branch-move guard's two segment
 * walks (top level and payload recursion), which are otherwise identical.
 */

/**
 * True when the shell options before a payload slot enable `execfail`:
 * `bash -O execfail -c ...`, `bash -o execfail -c ...`, or the attached
 * `-Oexecfail`/`-oexecfail` forms. Only `bash` is checked by the caller —
 * other shells reject the option, so their payload never runs anyway.
 * `from`/`to` bound the scan to the tokens between the shell word and the
 * payload flag, so a `-O execfail` after `-c` (a positional `$0`) does not
 * count.
 */
export function shellExecfail(toks: string[], from: number, to: number): boolean {
  for (let k = from; k < to; k++) {
    const a = toks[k];
    if (a === "-O" || a === "-o") {
      if (toks[k + 1] === "execfail") return true;
    } else if (a.startsWith("-Oexecfail") || a.startsWith("-oexecfail")) {
      return true;
    }
  }
  return false;
}

/**
 * The `execfail` state a `set` command's tokens leave behind, or undefined
 * when they never mention the option (`set -o vi`, a bare `set`). Call only
 * when `toks[i]` is `set`. `set -o execfail` enables it, `set +o execfail`
 * disables it; `-o`/`+o` consume the next word as the option name, and the
 * attached `-oexecfail`/`+oexecfail` spellings count too.
 */
export function setExecfail(toks: string[], i: number): boolean | undefined {
  let on: boolean | undefined;
  for (let k = i + 1; k < toks.length; k++) {
    const a = toks[k];
    if (a === "-o" || a === "+o") {
      if (toks[k + 1] === "execfail") on = a === "-o";
      k++;
    } else if (a.startsWith("-oexecfail")) {
      on = true;
    } else if (a.startsWith("+oexecfail")) {
      on = false;
    }
  }
  return on;
}

/**
 * Whether an `exec` seen in segment `si` ends the shell being scanned.
 * `seps` is the per-segment separator list (`seps[k]` precedes segment k).
 * `exec` replaces the shell only at this level's top level: inside `( )`,
 * a pipeline stage, or a background job it runs in a child, so the parent
 * shell — and the commands after it — still run. `execfail` keeps the
 * shell alive after a failed `exec`, so it also continues.
 */
export function execExitsShell(
  seps: string[],
  si: number,
  stackDepth: number,
  execfail: boolean,
): boolean {
  if (stackDepth > 0 || execfail) return false;
  const prev = seps[si];
  const next = seps[si + 1];
  if (prev === "|" || prev === "|&" || next === "|" || next === "|&") return false;
  if (next === "&") return false;
  return true;
}
