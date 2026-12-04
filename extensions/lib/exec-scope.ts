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
 * The shell state the segment walk carries between segments: the `execfail`
 * option (a shopt, so it survives a `cd` but not a subshell) and the
 * `GIT_DIR` a standalone assignment segment sets for the rest of the shell.
 *
 * The two walks the branch-move guard runs (top level and payload recursion)
 * are the same walk with different starting state, so the state lives here
 * rather than in both copies.
 */
export class ShellState {
  /** Whether `execfail` is on for the scanned shell. */
  execfail = false;
  /** The `GIT_DIR` the shell's environment carries. */
  gitDir: string | undefined;
  /** The `execfail` state of each open subshell. */
  private readonly execfailStack: boolean[] = [];

  /** A subshell starts: it inherits the options, and changes its own. */
  enterSubshell(): void {
    this.execfailStack.push(this.execfail);
  }

  /** The subshell ends: the parent's options are back. */
  leaveSubshell(): void {
    this.execfail = this.execfailStack.pop() ?? this.execfail;
  }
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
  if (prev === "&&" || prev === "||") return false;
  const end = listEndSep(seps, si);
  if (end === "&" || end === "|" || end === "|&") return false;
  return true;
}

/**
 * Whether the `exec` at `toks[i]` has a command to run. `exec` with no
 * command only applies redirections and leaves the shell in place, so it
 * does not end the shell. Options come first: `-a name` names the command,
 * and `--` ends the options, so `exec -- -weird` still runs a command.
 */
export function execHasCommand(toks: string[], i: number): boolean {
  let j = i + 1;
  for (; toks[j]?.startsWith("-") && toks[j] !== "-"; j++) {
    if (toks[j] === "--") {
      j++; // `--` ends options; what follows is the command, even `-foo`.
      break;
    }
    if (toks[j] === "-a") j++;
  }
  return j < toks.length;
}
