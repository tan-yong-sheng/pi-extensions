// danger-patterns.ts
//
// Destructive-command and orphan-escape detection for the bg_task tool.
//
// Keep this guard close to the extension so the background command policy is
// easy to audit and cannot silently drift from the tool that uses it.

// Destructive / sensitive patterns. These intentionally err on the side of
// rejecting ambiguous shell text: a background task is durable and may run
// without a human watching it.
//
// M2: best-effort regex, not a sandbox. Shell quoting (r''m, git 'push'),
// $(...) obfuscation, and full-path binaries can still evade it — the tool
// guidance says best-effort for exactly this reason. The patterns below
// catch the common literal forms; normalizeShellQuoting() closes the
// quote-concatenation class before matching.
const DANGER = [
  // Match recursive flags in any order (`-rf`, `-Rf`, `-f -r`, or
  // `--recursive`) and across shell substitutions/operators.
  /\brm\b[^\n;&|()]*--recursive\b/,
  /\brm\b[^\n;&|()]*\s-[^\s;&|()]*[rR][^\s;&|()]*(?:\s|$)/,
  /\b(?:sudo|chmod|mkfs(?:\.[^\s;&|()]+)?|dd)\b/,
  // Allow git options and arguments before the destructive subcommand.
  /\bgit\b[^\n;&|()]*\s+push\b/,
  /\bgit\b[^\n;&|()]*\s+reset\s+--hard\b/,
  /\bgit\b[^\n;&|()]*\s+clean\s+-[^\s;&|()]*f[^\s;&|()]*(?:\s|$)/,
  // M2: irreversible-deletion / ownership-loss tools with no undo.
  // `-delete` is find's own recursive delete (no rm involved). shred
  // matches the bare binary; `echo shred` (no-op word) over-matches —
  // accepted: over-refusing a benign echo is safe, under-refusing is not.
  /\bfind\b[^\n;&|()]*\s-delete\b/,
  /\bshred\b/,
  /\bchown\b/,
  // Catch `.env` and `.git/` when they are path components, including paths
  // such as `/workspace/.env` and command substitutions.
  /(?:^|[\s;&|()$'"`\/])\.env(?:[./\s;&|()$'"`]|$)/,
  /(?:^|[\s;&|()$'"`\/])\.git\//,
];

// Orphan-escape patterns: these create processes outside pueue's process group,
// so pueue's kill signal cannot reach them. The orphaned process survives
// session shutdown and runs indefinitely with no way to stop it from Pi.
// Verified by live testing (see the review findings):
//   - setsid: creates a new kernel session + process group, escaping pueue's
//     process-group kill. Both `setsid cmd` and `setsid cmd &` escape.
//   - os.setsid() / start_new_session=True: Python equivalents of setsid.
//   - tmux new-session / tmux new: spawns a persistent daemon server that was
//     never in pueue's process group. The tmux server survives task kill.
//   - screen -dmS / -d / -D: detaches a screen session to a persistent server.
//     The screen server survives task kill.
// Patterns that do NOT escape (confirmed by testing) and are NOT blocked:
//   - disown: child stays in the process group; pueue's group kill catches it.
//   - nohup: same as disown - stays in the process group.
//   - subprocess.Popen() without start_new_session: stays in the process group.
//   - docker run -d / kubectl: complex tools where detached mode may be
//     intentional; not blocked but the orphan risk should be documented.
const ESCAPE = [
  /\bsetsid\b/,
  /os\.setsid\s*\(/,
  /\bstart_new_session\s*[=:]\s*True\b/,
  /\btmux\s+new(?:-session)?\b/,
  // Accept options before `-d`/`-m`, e.g. `screen -S name -dm`.
  /\bscreen\b[^\n;&|()]*\s-[^\s;&|()]*[dDmM]/,
];

/** Strip shell quoting so quote-concatenation can't split guarded tokens
 * (M2: r''m, git 'push'). Removes single/double quotes and $''/"" forms
 * before matching — conservative: over-normalizing only risks refusing a
 * benign command, never allowing a destructive one. */
export function normalizeShellQuoting(command: string): string {
  return command
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, "$1")
    .replace(/\$"((?:[^"\\]|\\.)*)"/g, "$1")
    .replace(/'([^']*)'/g, "$1")
    .replace(/"([^"]*)"/g, "$1");
}

/** True if the command contains a destructive or orphan-escape pattern.
 * M2: quote normalization applies to BOTH lists — set's'id / tm'ux
 * new-session is the same concatenation bypass as r''m (OCR review). */
export function isDangerousCommand(command: string): boolean {
  const normalized = normalizeShellQuoting(command);
  return DANGER.some((pattern) => pattern.test(command) || pattern.test(normalized)) || ESCAPE.some((pattern) => pattern.test(command) || pattern.test(normalized));
}
