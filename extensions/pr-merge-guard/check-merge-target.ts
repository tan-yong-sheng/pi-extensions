import type { MergeTarget, MergeVerdict } from "./types.ts";
import { DEFAULT_HOSTS, parsePrUrl, sameCommit } from "./command-target.ts";
import { evaluateMerge } from "./evaluate-merge.ts";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { fetchSnapshot, parseRepoOverride, resolveViaPrView } from "../lib/pr-snapshot.ts";
import type { ResolvedPr } from "../lib/pr-snapshot.ts";
import { fetchHeadOid, fetchPullRequestById } from "./review-threads.ts";

export async function checkMergeTarget(
  target: MergeTarget,
  runGh: GhRunner,
): Promise<
  MergeVerdict & { error?: string; headRefOid?: string; pr?: { slug: string; number: number } }
> {
  if (target.admin) {
    return { allow: false, reasons: ["`gh pr merge --admin` bypasses branch protection and merge requirements"], error: "admin" };
  }
  if (target.unverifiable) {
    return {
      allow: false,
      reasons: [
        `this merge route cannot be verified: ${target.unverifiable}; use \`gh pr merge <n>\` or the GitHub UI so the guard can check it`,
      ],
      error: "unverifiable",
    };
  }
  if (target.graphqlIncomplete) {
    return {
      allow: false,
      reasons: ["GraphQL mergePullRequest detected but owner/repo/number could not be resolved statically; use `gh pr merge <n>` so the guard can verify it"],
      error: "graphql-incomplete",
    };
  }
  if (target.unresolvedCwd && !target.owner && target.repoOverride === undefined) {
    return { allow: false, reasons: ["could not resolve the working directory for this merge; run it from the repo root"], error: "cwd" };
  }

  let resolved: ResolvedPr | { error: string };
  if (target.owner && target.repoName && target.number !== undefined) {
    resolved = { owner: target.owner, repo: target.repoName, number: target.number };
  } else if (target.number !== undefined && target.repoOverride) {
    const ro = parseRepoOverride(target.repoOverride);
    if (!ro) return { allow: false, reasons: [`could not parse repo override "${target.repoOverride}"`], error: "repo" };
    resolved = { owner: ro.owner, repo: ro.repo, number: target.number };
  } else {
    resolved = await resolveViaPrView(target, runGh);
  }
  if ("error" in resolved) {
    return { allow: false, reasons: [`could not resolve the pull request: ${resolved.error}`], error: "resolve" };
  }

  const fetched = await fetchSnapshot(resolved.owner, resolved.repo, resolved.number, runGh);
  if (fetched.error || !fetched.snapshot) {
    return { allow: false, reasons: [`could not verify merge criteria: ${fetched.error ?? "unknown"}`], error: "fetch" };
  }
  const snapshot = fetched.snapshot;

  // A PR that lives on another host is read through that host but pinned
  // against this one; refuse it rather than trust a cross-host comparison.
  const url = parsePrUrl(snapshot.url);
  if (url && !DEFAULT_HOSTS.has(url.host.toLowerCase())) {
    return {
      allow: false,
      reasons: [
        `the pull request lives on a non-github.com host (${url.host}); the guard only pins github.com merges, so merge this one via the GitHub UI`,
      ],
      error: "host",
      headRefOid: snapshot.headRefOid ?? undefined,
    };
  }

  // A pin the caller already passed either matches the head we just validated
  // (nothing to add) or disagrees with it (the caller is merging a head this
  // check did not see).
  if (target.matchHeadCommit !== undefined && snapshot.headRefOid) {
    if (!sameCommit(target.matchHeadCommit, snapshot.headRefOid)) {
      return {
        allow: false,
        reasons: [
          `the merge is pinned to ${target.matchHeadCommit}, but the current head is ${snapshot.headRefOid}; drop --match-head-commit and let the guard pin the head it validated`,
        ],
        error: "pin-mismatch",
        headRefOid: snapshot.headRefOid,
      };
    }
  }

  // mergePullRequest merges the node named by pullRequestId, which need not be
  // the PR the owner/repo/number variables describe. Resolve the id and refuse
  // a merge whose mutation targets a different pull request.
  if (target.pullRequestId) {
    const idPr = await fetchPullRequestById(target.pullRequestId, runGh);
    if (idPr.error) {
      return {
        allow: false,
        reasons: [`could not verify that pullRequestId ${target.pullRequestId} is PR #${snapshot.number}: ${idPr.error}`],
        error: "pull-request-id",
        headRefOid: snapshot.headRefOid ?? undefined,
      };
    }
    const idOwner = idPr.owner ?? "";
    const idRepo = idPr.repo ?? "";
    if (
      idOwner.toLowerCase() !== resolved.owner.toLowerCase() ||
      idRepo.toLowerCase() !== resolved.repo.toLowerCase() ||
      idPr.number !== resolved.number
    ) {
      return {
        allow: false,
        reasons: [
          `the mutation targets ${idOwner}/${idRepo}#${idPr.number} via pullRequestId, not ${resolved.owner}/${resolved.repo}#${resolved.number}`,
        ],
        error: "pull-request-id",
        headRefOid: snapshot.headRefOid ?? undefined,
      };
    }
  }

  const verdict = evaluateMerge(snapshot);
  if (!verdict.allow) {
    return {
      ...verdict,
      headRefOid: snapshot.headRefOid ?? undefined,
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
    };
  }

  // The head can move between the snapshot and the merge. Re-read it now and
  // refuse to allow a merge whose head is no longer the one we validated.
  const head = await fetchHeadOid(resolved.owner, resolved.repo, resolved.number, runGh);
  if (head.error) {
    return {
      allow: false,
      reasons: [`could not re-check the PR head commit: ${head.error}`],
      error: "head",
    };
  }
  const headRefOid = snapshot.headRefOid ?? head.headRefOid ?? undefined;
  if (snapshot.headRefOid && head.headRefOid && head.headRefOid !== snapshot.headRefOid) {
    return {
      allow: false,
      reasons: [
        `the PR head moved during the check (validated ${snapshot.headRefOid.slice(0, 12)}, now ${head.headRefOid.slice(0, 12)}); re-check the merge criteria`,
      ],
      error: "head-moved",
    };
  }
  return { ...verdict, headRefOid };
}

