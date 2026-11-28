// pr-wait.ts — the watcher command, named the same way everywhere it is offered.
//
// Evidence (session mining, 2026-11): the babysit-pr watcher works and exits 0
// as soon as the PR is green/ready, but nothing named it at the moment an agent
// needed it, so 0 of 15 CI-pending merge blocks were followed by a pr-wait call
// and 9 retried the merge instead. Both the guard's block message and the
// post-push notice quote the command from here, so the path is spelled once.

import { existsSync } from "node:fs";
import { homedir } from "node:os";

/** Where the babysit-pr skill installs the watcher. */
export const PR_WAIT_SCRIPT = `${homedir()}/.pi/agent/skills/babysit-pr/scripts/pr-wait`;

/** The invocable name: the installed skill script, else a PATH `pr-wait`. */
export function prWaitBinary(): string {
  return existsSync(PR_WAIT_SCRIPT) ? PR_WAIT_SCRIPT : "pr-wait";
}

/**
 * Exact command that waits for one PR instead of polling by hand. `--until
 * ready` returns at the first green/ready event and exits 1 when action is
 * needed, so a single call replaces a `gh pr checks` loop.
 */
export function prWaitCommand(pr: number | string, repo?: string): string {
  const args = [prWaitBinary(), String(pr)];
  if (repo) args.push("--repo", repo);
  args.push("--until", "ready");
  return args.join(" ");
}