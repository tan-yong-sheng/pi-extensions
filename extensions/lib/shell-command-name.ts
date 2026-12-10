// lib/shell-command-name.ts — leaf module: no imports.
//
// The name a shell word names, and whether a word is an assignment. Both
// answers decide what a command *is*, and every guard has to answer them
// the same way, so they live here rather than in whichever module happened
// to need them first.
//
// This module exists as a leaf on purpose. The command-name helper is
// needed by `rtk-command`, which is needed by `heredoc-consumer`, which is
// needed by `shell-tokenize`, which is needed by `git-command` - so when
// the helper sat in `git-command`, that chain closed into an import cycle
// (`git-command -> shell-tokenize -> heredoc-consumer -> rtk-command ->
// git-command`). A module that imports nothing cannot close a cycle.

/**
 * Executable name of a token: last `/` segment, with a trailing `.exe`
 * dropped so `cd.exe`/`git.exe` read as `cd`/`git`.
 *
 * One owner for command recognition: `applyCd` decides pushd/popd behaviour
 * from exactly this answer, so a divergent second copy would make the tracked
 * cwd (and therefore which repo a guard looks up) disagree with the caller's
 * own gate. That gate is what decides whether a guarded command is blocked.
 */
export function base(cmd: string): string {
  const b = cmd.split("/").pop() ?? cmd;
  return b.endsWith(".exe") ? b.slice(0, -4) : b;
}

/**
 * The last path segment, with a trailing `.exe` dropped: `/usr/bin/gh` is
 * still `gh`, and `git.exe` is `git`.
 *
 * Delegates to `base` rather than answering the same question a second
 * way. The two answers used to diverge, and the divergence was a hole in
 * the branch-move guard: its `git` gate read `git.exe` as an unknown
 * command, so `git.exe switch feat` matched no branch move and slipped
 * past a guard that `git switch feat` does not. One owner, one answer.
 */
export function baseName(word: string): string {
  return base(word);
}

/** Whether a word is a `NAME=value` assignment. */
export function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word);
}
