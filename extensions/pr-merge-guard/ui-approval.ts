// ---------------------------------------------------------------------------
// Human approval for UI-surface pull requests
//
// The merge policy for a UI change is that it waits for a person, at every
// risk tier. The guard has to be able to tell whether that happened, so the
// approval has to be something durable and checkable from the remote, not an
// interactive prompt that only exists in one terminal session.
//
// The durable, verifiable representation chosen here is a GitHub review:
//   - an APPROVED review,
//   - submitted by a reviewer the repository recognises as a collaborator
//     (authorAssociation OWNER or MEMBER), so a review bot or an outside
//     contributor does not count,
//   - by someone other than the PR author, so an author cannot approve their
//     own change,
//   - against the exact head commit being merged, so an approval given for
//     older code does not carry over to a new push.
//
// Anything that cannot be read (network error, unparseable output, missing
// head) fails closed: the merge is refused, not allowed.
//
// The interactive prompt is deliberately NOT the mechanism. A prompt cannot be
// replayed by a non-interactive API route, and a session-local answer is not
// evidence that a human approved this specific head.
// ---------------------------------------------------------------------------

import type { GhRunner } from "../lib/pr-snapshot.ts";
import { hasUiSurface, uiSurfacePaths } from "./ui-surface.ts";

/** Collaborator associations that count as a human reviewer. */
const HUMAN_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

/** One review, as the guard reads it. */
interface ReviewNode {
  state?: string | null;
  commit?: { oid?: string | null } | null;
  author?: { login?: string | null } | null;
  authorAssociation?: string | null;
}

const APPROVAL_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
  "author{login}" +
  "reviews(last:100){nodes{state commit{oid} author{login} authorAssociation}}" +
  "}}}";

/** The changed files of a pull request, across every page. */
export async function fetchPrFiles(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ files: string[] } | { error: string }> {
  const res = await runGh(
    ["api", `repos/${owner}/${repo}/pulls/${number}/files`, "--paginate", "--slurp"],
    undefined,
  );
  if (!res.ok) {
    return { error: `gh api failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return { error: "gh api returned non-JSON output" };
  }
  const files: string[] = [];
  // `--slurp` returns one array of pages; a runner that answers with a bare
  // page array is handled too.
  const groups = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed : [parsed];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const entry of group) {
      const path = (entry as { filename?: unknown })?.filename;
      if (typeof path === "string") files.push(path);
    }
  }
  return { files };
}

/** Who approved, if a human collaborator did. */
export interface HumanApproval {
  approved: boolean;
  /** The approving login, when approved. */
  approver?: string;
  /** Why the approval could not be established. */
  error?: string;
}

/**
 * Read the human approval for a pull request at a specific head commit.
 *
 * Fails closed: any read error leaves `approved` false with an `error`.
 */
export async function fetchHumanApproval(
  owner: string,
  repo: string,
  number: number,
  headOid: string | null,
  runGh: GhRunner,
): Promise<HumanApproval> {
  const res = await runGh(
    [
      "api", "graphql",
      "-f", `query=${APPROVAL_QUERY}`,
      "-F", `owner=${owner}`,
      "-F", `repo=${repo}`,
      "-F", `number=${number}`,
    ],
    undefined,
  );
  if (!res.ok) {
    return { approved: false, error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
  }
  let data: {
    data?: {
      repository?: {
        pullRequest?: {
          author?: { login?: string | null } | null;
          reviews?: { nodes?: ReviewNode[] } | null;
        } | null;
      } | null;
    };
    errors?: { message?: string }[];
  };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { approved: false, error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { approved: false, error: `GitHub GraphQL error: ${data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300)}` };
  }
  const pr = data.data?.repository?.pullRequest;
  if (!pr) return { approved: false, error: "PR not found (null pullRequest)" };
  const author = pr.author?.login ?? null;
  const reviews = pr.reviews?.nodes ?? [];
  // A head commit is required: without it we cannot tell an approval for the
  // current code from one for older code, so the approval cannot count.
  if (!headOid) return { approved: false, error: "could not read the PR head commit, so the approval cannot be tied to the code being merged" };

  for (const review of reviews) {
    if (review.state !== "APPROVED") continue;
    const login = review.author?.login ?? null;
    if (!login) continue;
    if (login === author) continue; // An author does not approve their own change.
    if (!HUMAN_ASSOCIATIONS.has(review.authorAssociation ?? "")) continue; // Not a human collaborator.
    if ((review.commit?.oid ?? null) !== headOid) continue; // Approved older code.
    return { approved: true, approver: login };
  }
  return { approved: false };
}

/** The result of the UI-surface approval check. */
export interface UiApprovalVerdict {
  /** The merge may proceed. */
  allow: boolean;
  /** True when the PR touches a UI surface. */
  uiSurface: boolean;
  /** The UI-surface paths, when there are any. */
  paths: string[];
  /** The approving login, when approved. */
  approver?: string;
  /** Why the merge was refused. */
  reason?: string;
}

/**
 * Check a pull request against the UI-surface human-approval policy.
 *
 * A pull request that touches no UI surface is not affected by this policy.
 * One that does needs an approval from a human collaborator on the exact head
 * commit. Every read that fails leaves the merge refused.
 */
export async function checkUiSurfaceApproval(
  owner: string,
  repo: string,
  number: number,
  headOid: string | null,
  runGh: GhRunner,
): Promise<UiApprovalVerdict> {
  const fetched = await fetchPrFiles(owner, repo, number, runGh);
  if ("error" in fetched) {
    // Fail closed: we cannot prove the PR leaves the UI alone, so the UI
    // policy cannot be shown to be satisfied.
    return {
      allow: false,
      uiSurface: true,
      paths: [],
      reason: `could not read the changed files, so the UI-surface policy cannot be verified: ${fetched.error}`,
    };
  }
  const paths = uiSurfacePaths(fetched.files);
  if (paths.length === 0) {
    return { allow: true, uiSurface: false, paths: [] };
  }
  const approval = await fetchHumanApproval(owner, repo, number, headOid, runGh);
  if (approval.error) {
    return {
      allow: false,
      uiSurface: true,
      paths,
      reason: `could not read the human approval for this UI change: ${approval.error}`,
    };
  }
  if (!approval.approved) {
    return {
      allow: false,
      uiSurface: true,
      paths,
      reason:
        `this PR changes a UI surface (${paths.slice(0, 3).join(", ")}), so it needs an explicit human approval: ` +
        `an APPROVED review from a repository collaborator, on this exact head commit (${headOid ?? "unknown"}), ` +
        `from someone other than the author. Ask the repository owner to approve the PR on GitHub, then retry the merge`,
    };
  }
  return { allow: true, uiSurface: true, paths, approver: approval.approver };
}

export { hasUiSurface };
