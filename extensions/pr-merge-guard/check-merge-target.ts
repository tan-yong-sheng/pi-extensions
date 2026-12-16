import type { MergeBlockCode, MergeTarget, MergeVerdict } from "./types.ts";
import { DEFAULT_HOSTS, parsePrUrl, sameCommit } from "./command-target.ts";
import { evaluateMerge } from "./evaluate-merge.ts";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { fetchSnapshot, parseRepoOverride, resolveViaPrView } from "../lib/pr-snapshot.ts";
import type { ResolvedPr } from "../lib/pr-snapshot.ts";
import { fetchHeadOid, fetchStackInfo } from "./pr-lookup.ts";
import { checkUiSurfaceApproval } from "./ui-approval.ts";

export async function checkMergeTarget(
  target: MergeTarget,
  runGh: GhRunner,
): Promise<
  MergeVerdict & { error?: string; headRefOid?: string; pr?: { slug: string; number: number } }
> {
  if (target.admin) {
    return { allow: false, reasons: ["`gh pr merge --admin` bypasses branch protection and merge requirements"], error: "admin" };
  }
  if (target.bypassRules) {
    return {
      allow: false,
      reasons: [
        "`bypass_rules=true` skips the repository rules for this merge, like `gh pr merge --admin`; the guard refuses it",
      ],
      error: "admin",
    };
  }
  if (target.unverifiable) {
    return {
      allow: false,
      reasons: [
        `this merge route cannot be verified: ${target.unverifiable}; use \`gh pr merge <n>\` on a github.com pull request so the guard can check it`,
      ],
      codes: ["unverifiable-route"],
      error: "unverifiable",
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

  // A UI change waits for a human, at every risk tier. The approval is read
  // from the remote (an APPROVED review by a collaborator on this exact head)
  // so it is durable and verifiable on any route, including a non-interactive
  // one. Any read that fails refuses the merge.
  //
  // This runs right after the snapshot is read, before any route-specific
  // refusal. A refusal that returned earlier would carry no UI code, and the
  // guard would offer the GitHub UI as an escape route for exactly the policy
  // it exists to enforce. Every refusal below therefore carries the UI
  // reason and code, so a UI PR is recognised as a UI PR on every path.
  const ui = await checkUiSurfaceApproval(
    resolved.owner,
    resolved.repo,
    resolved.number,
    snapshot.headRefOid,
    runGh,
  );
  const uiCodes: MergeBlockCode[] = ui.allow
    ? []
    : [ui.lookupError ? "ui-approval-lookup" : "ui-approval"];
  const uiReasons: string[] = ui.allow
    ? []
    : [ui.reason ?? "this PR changes a UI surface and needs a human approval"];

  // A PR that lives on another host is read through that host but pinned
  // against this one; refuse it rather than trust a cross-host comparison.
  const url = parsePrUrl(snapshot.url);
  if (url && !DEFAULT_HOSTS.has(url.host.toLowerCase())) {
    return {
      allow: false,
      reasons: [
        ...uiReasons,
        `the pull request lives on a non-github.com host (${url.host}); the guard only pins github.com merges, so this merge route is refused`,
      ],
      codes: uiCodes,
      error: "host",
      headRefOid: snapshot.headRefOid ?? undefined,
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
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
          ...uiReasons,
          `the merge is pinned to ${target.matchHeadCommit}, but the current head is ${snapshot.headRefOid}; drop --match-head-commit and let the guard pin the head it validated`,
        ],
        codes: uiCodes,
        error: "pin-mismatch",
        headRefOid: snapshot.headRefOid,
        pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
      };
    }
  }

  if (target.route === "api" && target.apiPin === undefined) {
    return {
      allow: false,
      reasons: [
        ...uiReasons,
        "this route cannot be pinned to the validated head, so the PR could move between the check and the merge; pass the validated head as `sha` or use `gh pr merge <n>`",
      ],
      codes: uiCodes,
      error: "unpinned-route",
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
    };
  }

  // The REST merge route carries its own pin as `sha`. GitHub refuses the
  // merge when the head has moved past it, so a matching pin makes the route
  // as safe as `gh pr merge --match-head-commit`.
  if (target.apiPin !== undefined) {
    if (!snapshot.headRefOid) {
      return {
        allow: false,
        reasons: [
          ...uiReasons,
          "could not read the pull request head, so the pin this merge carries cannot be verified",
        ],
        codes: uiCodes,
        error: "pin-unverifiable",
        pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
      };
    }
    if (!sameCommit(target.apiPin, snapshot.headRefOid)) {
      return {
        allow: false,
        reasons: [
          ...uiReasons,
          `the merge is pinned to ${target.apiPin}, but the current head is ${snapshot.headRefOid}; GitHub would refuse the merge because the head moved. Re-run against the current head and validate again`,
        ],
        codes: uiCodes,
        error: "pin-mismatch",
        headRefOid: snapshot.headRefOid,
        pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
      };
    }
  }

  const verdict = evaluateMerge(snapshot);

  if (!verdict.allow || uiReasons.length > 0) {
    return {
      allow: false,
      reasons: [...verdict.reasons, ...uiReasons],
      codes: [...(verdict.codes ?? []), ...uiCodes],
      headRefOid: snapshot.headRefOid ?? undefined,
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
    };
  }

  // The head can move between the snapshot and the merge. Re-read it now and
  // refuse to allow a merge whose head is no longer the one we validated.
  const head = await fetchHeadOid(resolved.owner, resolved.repo, resolved.number, runGh);
  if (head.error) {
    return { allow: false, reasons: [...uiReasons, `could not re-check the PR head commit: ${head.error}`], codes: uiCodes, error: "head", pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number } };
  }
  const headRefOid = snapshot.headRefOid ?? head.headRefOid ?? undefined;
  if (snapshot.headRefOid && head.headRefOid && head.headRefOid !== snapshot.headRefOid) {
    return {
      allow: false,
      reasons: [
        ...uiReasons,
        `the PR head moved during the check (validated ${snapshot.headRefOid.slice(0, 12)}, now ${head.headRefOid.slice(0, 12)}); re-check the merge criteria`,
      ],
      codes: uiCodes,
      error: "head-moved",
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
    };
  }

  // The asynchronous merge endpoint merges a stacked PR together with every
  // open PR BELOW it in the stack, and GitHub runs no branch protection for
  // those. Only the requested PR carries a pin, so the guard allows this
  // route for the BOTTOM-most open PR of its stack: that merge lands exactly
  // the one pull request the pin covers.
  //
  // A PR above the bottom would take the open PRs below it along, without a
  // pin and without branch protection, so it is refused and names them.
  if (target.asyncMerge) {
    const stack = await fetchStackInfo(resolved.owner, resolved.repo, resolved.number, runGh);
    if (stack.error) {
      return {
        allow: false,
        reasons: [
          ...uiReasons,
          `this is an asynchronous stack merge, and the stack could not be read: ${stack.error}`,
        ],
        codes: uiCodes,
        error: "stack",
        pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
      };
    }
    if (stack.stack) {
      // The bottom of the stack is the PR that is based on the stack's own
      // base branch. It is found that way rather than by position in the
      // array, so a different order in the answer cannot change the answer.
      // More than one such PR means the answer is not a single stack, and the
      // bottom cannot be identified.
      const bottoms = stack.stack.open.filter((m) => m.baseRef === stack.stack?.baseRef);
      if (bottoms.length !== 1) {
        return {
          allow: false,
          reasons: [
            ...uiReasons,
            `this is an asynchronous stack merge, and the bottom of stack #${stack.stack.stackNumber} (based on ${stack.stack.baseRef}) could not be identified`,
          ],
          codes: uiCodes,
          error: "stack",
          pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
        };
      }
      if (bottoms[0].number !== resolved.number) {
        // Walk down from the requested PR through base branches: each step's
        // base branch is the head branch of the PR below it. These are the
        // PRs the async merge would land along with the requested one.
        const below: { number: number }[] = [];
        const seen = new Set<number>([resolved.number]);
        let cursor = stack.stack.open.find((m) => m.number === resolved.number);
        while (cursor && cursor.baseRef !== stack.stack.baseRef) {
          const base = cursor.baseRef;
          const parent = stack.stack.open.find(
            (m) => m.headRefName === base && !seen.has(m.number),
          );
          if (!parent) break;
          below.push(parent);
          seen.add(parent.number);
          cursor = parent;
        }
        const named = below.map((m) => `#${m.number}`).join(", ");
        return {
          allow: false,
          reasons: [
            named
              ? `this is an asynchronous stack merge: merging PR #${resolved.number} would also merge the open pull requests below it in stack #${stack.stack.stackNumber} (${named}), which carry no head pin and would skip branch protection; merge the bottom of the stack first`
              : `this is an asynchronous stack merge: merging PR #${resolved.number} would also merge the open pull requests below it in stack #${stack.stack.stackNumber}, which carry no head pin`,
          ],
          error: "stack",
        };
      }
      // The stack lists the head this PR has. A head that differs from the
      // one the guard validated means the PR moved during the check.
      if (bottoms[0].headRefOid !== snapshot.headRefOid) {
        return {
          allow: false,
          reasons: [
            `the PR head moved during the check (validated ${snapshot.headRefOid?.slice(0, 12)}, stack says ${bottoms[0].headRefOid.slice(0, 12)}); re-check the merge criteria`,
          ],
          error: "head-moved",
        };
      }
    }
  }
  if (target.asyncMerge && !target.apiPin) {
    return {
      allow: false,
      reasons: [
        ...uiReasons,
        "this merge endpoint supports asynchronous stack merges; only a REST merge with a verified `sha` pin is allowed",
      ],
      codes: uiCodes,
      error: "unverifiable",
      pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number },
    };
  }
  return { ...verdict, headRefOid, pr: { slug: `${resolved.owner}/${resolved.repo}`, number: resolved.number } };
}

