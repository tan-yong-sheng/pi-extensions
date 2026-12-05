/**
 * Shell semantics the branch-move guard needs but cannot see by reading
 * tokens: when `exec` really ends the shell, when an option change
 * reaches the scanned shell, and what a command word after `exec` is.
 *
 * The rules here are bash's, verified against a real bash: `execfail` is a
 * `shopt` option (not a `set -o` option), a `shopt` inside a subshell or a
 * pipeline stage cannot change the parent shell, and `exec` only replaces
 * the shell when it runs in that shell, is not short-circuited, and carries
 * no redirection that can fail first.
 */

/**
 * True when the shell options before a payload slot enable `execfail`:
 * `bash -O execfail -c ...` or the attached `-Oexecfail` form. `execfail`
 * is a bash `shopt` option, so only `-O` (shopt) counts: `bash -o execfail`
 * is rejected by bash before the payload runs. Only `bash` is checked by
 * the caller — other shells reject the option, so their payload never runs
 * anyway. `from`/`to` bound the scan to the tokens between the shell word
 * and the payload flag, so a `-O execfail` after `-c` (a positional `$0`)
 * does not count.
 */
export function shellExecfail(toks: string[], from: number, to: number): boolean {
  for (let k = from; k < to; k++) {
    const a = toks[k];
    if (a === "-O") {
      if (toks[k + 1] === "execfail") return true;
    } else if (a.startsWith("-Oexecfail")) {
      return true;
    }
  }
  return false;
}

/**
 * The `execfail` state a `shopt` command's tokens leave behind, or undefined
 * when they never mention the option (`shopt -s nullglob`, a bare `shopt`).
 * Call only when `toks[i]` is `shopt`. `shopt -s execfail` enables it,
 * `shopt -u execfail` disables it; the last mention wins. `set -o execfail`
 * is not a thing in bash (`execfail` is a shopt, not a `set -o` option), so
 * `set` commands never reach this.
 */
export function shoptExecfail(toks: string[], i: number): boolean | undefined {
  let on: boolean | undefined;
  let mode: boolean | undefined;
  for (let k = i + 1; k < toks.length; k++) {
    const a = toks[k];
    if (a === "-s") {
      mode = true;
      continue;
    }
    if (a === "-u") {
      mode = false;
      continue;
    }
    if (a.startsWith("-")) continue; // -p, -q, -o and clusters: not state we track
    if (a === "execfail" && mode !== undefined) on = mode;
  }
  return on;
}

/**
 * The separator that ends the AND-OR list containing segment `si`: the first
 * separator after `si` that is not `&&` or `||`. `seps[k]` precedes segment
 * `k`, so the list's terminator is `seps[k+1]` once the `&&`/`||` chain is
 * exhausted. Undefined past the end.
 */
function listEndSep(seps: string[], si: number): string | undefined {
  let k = si;
  while (seps[k + 1] === "&&" || seps[k + 1] === "||") k++;
  return seps[k + 1];
}

/**
 * Whether segment `si` runs in the shell being scanned, rather than in a
 * child process whose option changes cannot reach the parent: inside `( )`
 * (`stackDepth > 0`), a pipeline stage (`|`/`|&` on either side), or a
 * background job (the AND-OR list terminates with `&`). `{ }` shares the
 * shell and pipeline/background `&&`/`||` siblings do not, so only the
 * list's own terminator decides.
 */
export function runsInCurrentShell(
  seps: string[],
  si: number,
  stackDepth: number,
): boolean {
  if (stackDepth > 0) return false;
  const prev = seps[si];
  const next = seps[si + 1];
  if (prev === "|" || prev === "|&" || next === "|" || next === "|&") return false;
  return listEndSep(seps, si) !== "&";
}

/**
 * Whether an `exec` in segment `si` ends the shell being scanned.
 * `seps` is the per-segment separator list (`seps[k]` precedes segment k).
 * `exec` replaces the shell only when it actually runs in the scanned shell:
 * not inside `( )`, a pipeline stage, or a background job; not conditional
 * on `&&`/`||` (a short-circuited `exec` never runs and the shell goes on);
 * not carrying a redirection that can fail before the exec (`exec true <
 * /missing` leaves the shell alive); and not under `execfail`, which keeps
 * the shell alive after a failed `exec`.
 */
export function execExitsShell(
  seps: string[],
  si: number,
  stackDepth: number,
  execfail: boolean,
  hasRedirection: boolean,
): boolean {
  if (stackDepth > 0 || execfail || hasRedirection) return false;
  const prev = seps[si];
  if (prev === "&&" || prev === "||" || prev === "|" || prev === "|&") return false;
  const end = listEndSep(seps, si);
  if (end === "&" || end === "|" || end === "|&") return false;
  return true;
}

/**
 * The index of the command `exec` at `toks[i]` would run, or -1 when its
 * options are invalid (bash rejects the call before the command slot) and
 * `toks.length` when the options are valid but name no command. Bash accepts
 * `-c`/`-l` clusters, `-a name` (attached or the next token), and `--`;
 * anything else is not an `exec` command.
 */
export function execCommandIndex(toks: string[], i: number): number {
  let j = i + 1;
  while (j < toks.length) {
    const a = toks[j];
    if (a === "--") return j + 1 < toks.length ? j + 1 : toks.length;
    if (!a.startsWith("-") || a === "-") return j;
    if (a.startsWith("--")) return -1;
    const chars = a.slice(1);
    let k = 0;
    while (k < chars.length) {
      const ch = chars[k];
      if (ch === "c" || ch === "l") {
        k++;
        continue;
      }
      if (ch !== "a") return -1;
      if (k + 1 < chars.length) {
        k = chars.length; // `-aname`: the rest of this token is the name.
      } else {
        if (j + 1 >= toks.length) return -1; // `-a` requires a name.
        j++; // `-a name`: the name is the next token.
      }
      break;
    }
    j++;
  }
  return toks.length;
}

/**
 * Whether the `exec` at `toks[i]` has a command to run. `exec` with no
 * command only applies redirections and leaves the shell in place, so it
 * does not end the shell. Unknown options are rejected: bash does not run
 * the command slot after `exec -z`, so there is no replacement to track.
 */
export function execHasCommand(toks: string[], i: number): boolean {
  const j = execCommandIndex(toks, i);
  return j >= 0 && j < toks.length;
}
