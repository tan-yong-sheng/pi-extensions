import { extractInnerCommands, splitSegments, splitTokens } from "../lib/shell-tokenize.ts";
import { applyCd } from "../lib/git-command.ts";
import type { CwdState } from "../lib/git-command.ts";
import { base } from "../lib/git-command.ts";
import { SHELLS, shellPayload, unwrapPrefixes } from "../git-trunk-commit-guard.ts";
import type { MergeTarget } from "./types.ts";
import { DEFAULT_HOSTS, isDefaultHost } from "./command-target.ts";
import { parseGhCall } from "./gh-api-args.ts";

// ---------------------------------------------------------------------------
// Shell walking: find every merge attempt in a command string
// ---------------------------------------------------------------------------

/**
 * Find all PR merge attempts in a shell command, tracking cwd through
 * cd/pushd/popd and subshells. Mirrors findGitCallSitesIn.
 */
export function findMergeSites(command: string, sessionCwd: string): MergeTarget[] {
  return findMergeSitesIn(command, { path: sessionCwd });
}

function findMergeSitesIn(command: string, start: CwdState): MergeTarget[] {
  const sites: MergeTarget[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];
  for (const seg of splitSegments(command)) {
    if (seg === "(") { stack.push(cur); continue; }
    if (seg === ")") { if (stack.length > 0) cur = stack.pop() as CwdState; continue; }
    for (const inner of extractInnerCommands(seg)) {
      // Inner commands inherit the current cwd at this point.
      for (const site of findMergeSitesIn(inner, cur)) sites.push(site);
    }
    const { rest: stripped, scans, env } = unwrapPrefixes(splitTokens(seg));
    for (const payload of scans) {
      for (const site of findMergeSitesIn(payload, cur)) sites.push(site);
    }
    if (stripped.length === 0) continue;
    const head = base(stripped[0]);
    if (head === "cd" || head === "pushd" || head === "popd") {
      cur = applyCd(stripped, cur);
      continue;
    }
    if (SHELLS.has(head)) {
      const payload = shellPayload(stripped);
      if (payload !== null) {
        for (const site of findMergeSitesIn(payload, cur)) sites.push(site);
      }
      continue;
    }
    const target = parseGhCall(stripped);
    if (!target) continue;
    const ghRepo = env.GH_REPO;
    if (ghRepo && !target.repoOverride && !target.owner) {
      target.repoOverride = ghRepo;
    }
    // The host check belongs after the override is applied: GH_REPO can name a
    // host that -R never did, and checking earlier would read the PR on the
    // default server while the merge lands on the enterprise one.
    if (target.repoOverride !== undefined && !target.unverifiable && !isDefaultHost(target.repoOverride)) {
      target.unverifiable = `the repository override targets a non-github.com host (${target.repoOverride.split("/")[0]})`;
    }
    // GH_HOST points gh at another host for every command in this segment, so
    // a merge it launches is not the one the default-host checks above read.
    const ghHost = env.GH_HOST;
    if (ghHost !== undefined && !target.unverifiable && !DEFAULT_HOSTS.has(ghHost.toLowerCase())) {
      target.unverifiable = `GH_HOST targets a non-github.com host (${ghHost})`;
    }
    target.cwd = cur.path;
    if (cur.unresolved) target.unresolvedCwd = true;
    sites.push(target);
  }
  return sites;
}

