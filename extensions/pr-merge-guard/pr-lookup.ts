import type { GhRunner } from "../lib/pr-snapshot.ts";

// ---------------------------------------------------------------------------
// Pull-request identity lookups
//
// The merge guard needs two facts about a pull request: where it lives
// (owner/repo/number) and the exact head commit it validated. Review-thread
// listing and resolving is not the guard's job either: the guard only counts
// unresolved threads and its remedy names plain `gh api graphql` commands
// (lib/pr-threads.ts) — ADR-0008.
// ---------------------------------------------------------------------------

const HEAD_OID_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){headRefOid}}}";

/** Re-read the PR head commit. Used to detect a head that moved during the check. */
export async function fetchHeadOid(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ headRefOid?: string; error?: string }> {
  const args = [
    "api", "graphql",
    "-f", `query=${HEAD_OID_QUERY}`,
    "-F", `owner=${owner}`,
    "-F", `repo=${repo}`,
    "-F", `number=${number}`,
  ];
  const res = await runGh(args, undefined);
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: { repository?: { pullRequest?: { headRefOid?: string | null } | null } | null };
    errors?: { message?: string }[];
  };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  const oid = data.data?.repository?.pullRequest?.headRefOid;
  if (typeof oid !== "string" || oid.length === 0) {
    return { error: "PR not found (null pullRequest)" };
  }
  return { headRefOid: oid };
}

/** One open PR in a stack. */
export interface StackMember {
  number: number;
  headRefOid: string;
  /** The branch this PR is based on. */
  baseRef: string;
  /** The branch this PR's head lives on, which is the next PR's base. */
  headRefName: string;
}

/** The stack a pull request belongs to, as the stacks endpoint describes it. */
export interface StackInfo {
  /** The stack's own number, used to name it in a message. */
  stackNumber: number;
  /** The branch the stack is based on. */
  baseRef: string;
  /** Every open PR in the stack. */
  open: StackMember[];
}

interface RawStack {
  number?: unknown;
  base?: { ref?: unknown } | null;
  pull_requests?: unknown;
}

/**
 * The stack this pull request belongs to, or null when it is in no stack.
 *
 * `PUT .../pulls/{n}/merge-async` merges a stacked pull request together with
 * every open downstack PR, and GitHub runs no branch protection for them. The
 * guard therefore has to know the stack before it allows that route.
 *
 * Every malformed answer fails closed: an unreadable stack is an error, not
 * an empty stack. Reading an empty stack where there is one would let a merge
 * land PRs the guard never looked at.
 */
export async function fetchStackInfo(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ stack: StackInfo | null; error?: string }> {
  const res = await runGh(
    // The endpoint filters by pull_request, but the page size is asked for
    // explicitly so a long stack list can never truncate the answer.
    ["api", `repos/${owner}/${repo}/stacks?pull_request=${number}&per_page=100`],
    undefined,
  );
  if (!res.ok) {
    const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300);
    // A repository with no stacks answers 200 with an empty array, so a 404
    // here is a repository or endpoint that does not exist, not an empty
    // stack. Only an empty array means "no stack".
    return { stack: null, error: `the stacks endpoint could not be read: ${detail}` };
  }
  let stacks: unknown;
  try {
    stacks = JSON.parse(res.stdout);
  } catch {
    return { stack: null, error: "the stacks endpoint returned non-JSON output" };
  }
  if (!Array.isArray(stacks)) return { stack: null, error: "the stacks endpoint returned no array" };
  // Validate every record and every member before any of them is used. A
  // malformed record after the matching one would otherwise be skipped by the
  // early return, and the guard would read it as a clean answer.
  for (const raw of stacks as RawStack[]) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.pull_requests)) {
      return { stack: null, error: "the stacks endpoint returned a stack without a pull request list" };
    }
    if (typeof raw.number !== "number") {
      return { stack: null, error: "the stacks endpoint returned a stack without a number" };
    }
    for (const p of raw.pull_requests as unknown[]) {
      if (!p || typeof p !== "object" || typeof (p as { number?: unknown }).number !== "number") {
        return { stack: null, error: "the stacks endpoint listed a pull request without a number" };
      }
    }
  }
  // A PR can only be in one stack, so two matches contradict the answer. The
  // guard cannot tell which stack the merge would land on, and picking the
  // first would validate the wrong one.
  let matched: RawStack | null = null;
  let matchCount = 0;
  for (const raw of stacks as RawStack[]) {
    const members = raw.pull_requests as { number: number }[];
    if (members.some((p) => p.number === number)) {
      matchCount += 1;
      matched = raw;
    }
  }
  if (matchCount > 1) {
    return {
      stack: null,
      error: `the stacks endpoint listed PR #${number} in ${matchCount} stacks`,
    };
  }
  if (matched) {
    // The list endpoint does not say which branch each pull request is based
    // on, and the guard needs that to find the bottom of the stack. The
    // single-stack endpoint does.
    const stackNumber = matched.number as number;
    const detail = await fetchStackDetail(owner, repo, stackNumber, number, runGh);
    if (detail.error) return { stack: null, error: detail.error };
    return detail;
  }
  // The endpoint filters by pull_request, so a PR that is in a stack comes
  // back as that stack. A non-empty answer with no match contradicts the
  // request, and reading it as "in no stack" would let a stack merge go
  // unchecked.
  if (stacks.length > 0) {
    return {
      stack: null,
      error: `the stacks endpoint returned ${stacks.length} stack(s) but none lists PR #${number}`,
    };
  }
  return { stack: null };
}

/** The full stack, from the endpoint that describes each pull request's base. */
async function fetchStackDetail(
  owner: string,
  repo: string,
  stackNumber: number,
  number: number,
  runGh: GhRunner,
): Promise<{ stack: StackInfo | null; error?: string }> {
  const res = await runGh(["api", `repos/${owner}/${repo}/stacks/${stackNumber}`], undefined);
  if (!res.ok) {
    const detail = (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300);
    return { stack: null, error: `stack #${stackNumber} could not be read: ${detail}` };
  }
  let raw: RawStack;
  try {
    raw = JSON.parse(res.stdout) as RawStack;
  } catch {
    return { stack: null, error: `stack #${stackNumber} returned non-JSON output` };
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.pull_requests)) {
    return { stack: null, error: `stack #${stackNumber} came back without a pull request list` };
  }
  if (typeof raw.number !== "number") {
    return { stack: null, error: `stack #${stackNumber} came back without a number` };
  }
  // The answer must describe the stack that was asked for: a different number
  // would be validated in place of the requested one.
  if (raw.number !== stackNumber) {
    return { stack: null, error: `stack #${stackNumber} came back as stack #${raw.number}` };
  }
  const baseRef = raw.base?.ref;
  if (typeof baseRef !== "string" || baseRef.length === 0) {
    return { stack: null, error: `stack #${stackNumber} came back without a base branch` };
  }
  const prs = raw.pull_requests as {
    number?: unknown;
    state?: unknown;
    base?: { ref?: unknown } | null;
    head?: { ref?: unknown; sha?: unknown } | null;
  }[];
  const open: StackMember[] = [];
  let sawRequested = false;
  let requestedIsOpen = false;
  for (const p of prs) {
    if (!p || typeof p !== "object" || typeof p.number !== "number") {
      return { stack: null, error: `stack #${stackNumber} listed a pull request without a number` };
    }
    // Reject an unknown state instead of reading it as closed: a malformed
    // answer that hid an open member would let the guard treat a PR above the
    // bottom as the bottom. The API answers "open" or "closed" (a merged PR
    // is closed with merged_at set).
    if (p.state !== "open" && p.state !== "closed") {
      return { stack: null, error: `stack #${stackNumber} listed PR #${p.number} without a valid state` };
    }
    if (p.number === number) {
      // A second entry for the requested PR contradicts the first. Taking the
      // later one would let a closed entry be overwritten by an open one and
      // the stack would pass.
      if (sawRequested) {
        return { stack: null, error: `stack #${stackNumber} listed PR #${number} more than once` };
      }
      sawRequested = true;
      requestedIsOpen = p.state === "open";
    }
    if (p.state !== "open") continue;
    const sha = p.head?.sha;
    if (typeof sha !== "string" || sha.length === 0) {
      return { stack: null, error: `could not read the head of stacked PR #${p.number}` };
    }
    const headRefName = p.head?.ref;
    if (typeof headRefName !== "string" || headRefName.length === 0) {
      return { stack: null, error: `could not read the head branch of stacked PR #${p.number}` };
    }
    const prBase = p.base?.ref;
    if (typeof prBase !== "string" || prBase.length === 0) {
      return { stack: null, error: `could not read the base branch of stacked PR #${p.number}` };
    }
    open.push({ number: p.number, headRefOid: sha, baseRef: prBase, headRefName });
  }
  // Membership can change between the list and detail reads. Without this the
  // guard would validate a stack the requested PR is no longer part of.
  if (!sawRequested) {
    return { stack: null, error: `stack #${stackNumber} no longer lists PR #${number}` };
  }
  // The PR being merged must itself be open. A closed answer for it cannot be
  // checked as an open member, so its head SHA, base and head branch would
  // never be read; answering with the rest of the stack would let the guard
  // merge a PR it never validated.
  if (!requestedIsOpen) {
    return { stack: null, error: `stack #${stackNumber} lists PR #${number} as not open` };
  }
  return { stack: { stackNumber: raw.number, baseRef, open } };
}
