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
//     (authorAssociation OWNER or MEMBER) whose actor is a User, not a bot,
//     so a review bot or an outside contributor does not count,
//   - by someone other than the PR author, so an author cannot approve their
//     own change,
//   - against the exact head commit being merged, so an approval given for
//     older code does not carry over to a new push.
//
// Anything that cannot be read (network error, unparseable or unexpected
// output, missing head, missing author) fails closed: the merge is refused,
// not allowed.
//
// The interactive prompt is deliberately NOT the mechanism. A prompt cannot be
// replayed by a non-interactive API route, and a session-local answer is not
// evidence that a human approved this specific head.
// ---------------------------------------------------------------------------

import type { GhRunner } from "../lib/pr-snapshot.ts";
import { hasUiSurface, uiSurfacePaths } from "./ui-surface.ts";

/** Collaborator associations that count as a human reviewer. */
const HUMAN_ASSOCIATIONS = new Set(["OWNER", "MEMBER"]);

/** Reviews read per page, and the page cap (1000 reviews). */
const REVIEWS_PAGE = 100;
const REVIEWS_MAX_PAGES = 10;

/** The GitHub changed-file endpoint returns at most 3000 files. */
const FILES_MAX = 3000;

/** How much of one path is shown in an agent-visible message. */
const PATH_DISPLAY_MAX = 120;

/** One review, as the guard reads it. */
interface ReviewNode {
  state?: string | null;
  commit?: { oid?: string | null } | null;
  author?: { login?: string | null; __typename?: string | null } | null;
  authorAssociation?: string | null;
  submittedAt?: string | null;
}

const APPROVAL_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
  "author{login}" +
  `reviews(first:${REVIEWS_PAGE},after:$cursor){nodes{state submittedAt commit{oid} author{login __typename} authorAssociation}` +
  "pageInfo{hasNextPage endCursor}}" +
  "}}}";

/**
 * How many files the pull request changes, read from the PR itself.
 *
 * The changed-file endpoint returns at most 3000 entries, so a list without
 * a count cannot be shown to be complete. A failed or unusable count is an
 * error: the caller then treats the file list as unverified.
 */
export async function fetchPrChangedFileCount(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ changedFiles: number } | { error: string }> {
  const res = await runGh(["api", `repos/${owner}/${repo}/pulls/${number}`], undefined);
  if (!res.ok) {
    return { error: `gh api failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
  }
  let parsed: { changed_files?: unknown };
  try {
    parsed = JSON.parse(res.stdout) as { changed_files?: unknown };
  } catch {
    return { error: "gh api returned non-JSON output for the changed-file count" };
  }
  if (typeof parsed?.changed_files !== "number" || !Number.isInteger(parsed.changed_files)) {
    return { error: "gh api returned no usable changed_files count" };
  }
  if (parsed.changed_files <= 0) {
    return { error: "gh api reported no changed files" };
  }
  return { changedFiles: parsed.changed_files };
}

/** The changed files of a pull request, across every page. */
export async function fetchPrFiles(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ files: string[] } | { error: string }> {
  // The changed-file count comes first: the files endpoint is capped, so the
  // list can be short of the real set and we need the count to notice.
  const count = await fetchPrChangedFileCount(owner, repo, number, runGh);
  if ("error" in count) return { error: count.error };
  const changedFiles = count.changedFiles;
  if (changedFiles > FILES_MAX) {
    return {
      error:
        `the PR changes ${changedFiles} files, more than the ${FILES_MAX} the changed-file endpoint returns; ` +
        `the UI-surface policy cannot be verified on a truncated list`,
    };
  }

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
  if (!Array.isArray(parsed)) {
    return { error: "gh api returned an unexpected files response" };
  }
  const files: string[] = [];
  // `--slurp` returns one array of pages; a runner that answers with a bare
  // page array is handled too. A malformed group or entry is a lookup error,
  // never an empty file list: treating it as "no UI files" would let a UI
  // change slip past the approval policy.
  const groups = parsed.every((group) => Array.isArray(group)) ? (parsed as unknown[][]) : [parsed];
  for (const group of groups) {
    if (!Array.isArray(group)) return { error: "gh api returned an unexpected files page" };
    for (const entry of group) {
      const path = (entry as { filename?: unknown } | null)?.filename;
      if (typeof entry !== "object" || entry === null || typeof path !== "string") {
        return { error: "gh api returned a malformed file entry" };
      }
      files.push(path);
    }
  }
  // A pull request always has at least one changed file. An empty list means
  // the read did not return what was asked for, so it is a lookup error
  // rather than a PR that touches nothing.
  if (files.length === 0) {
    return { error: "gh api returned no changed files" };
  }
  // The files endpoint caps at 3000 entries, and a truncated list would let
  // a UI change hide behind the cap. Compare against the count the PR
  // reports: a short list is an incomplete read, so fail closed.
  if (files.length < changedFiles) {
    return {
      error:
        `gh api returned ${files.length} changed files but the PR reports ${changedFiles}; ` +
        `the list is incomplete, so the UI-surface policy cannot be verified`,
    };
  }
  return { files };
}

/**
 * Render one attacker-controlled path safely for an agent-visible message.
 *
 * A PR filename is chosen by whoever opened the PR, and the block reason is
 * read by an agent. Control characters and newlines would let a filename
 * forge extra lines in that message, so they are stripped; the path is
 * length-bounded and quoted so the reader can see exactly what was shown.
 */
export function safePathForDisplay(path: string): string {
	const cleaned = path
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")
		.trim();
	const bounded = cleaned.length > PATH_DISPLAY_MAX ? `${cleaned.slice(0, PATH_DISPLAY_MAX)}...` : cleaned;
	return `"${bounded}"`;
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
 * Fails closed: any read error, malformed response, or missing author/head
 * leaves `approved` false with an `error`.
 */
export async function fetchHumanApproval(
  owner: string,
  repo: string,
  number: number,
  headOid: string | null,
  runGh: GhRunner,
): Promise<HumanApproval> {
  if (!headOid) {
    return { approved: false, error: "could not read the PR head commit, so the approval cannot be tied to the code being merged" };
  }

  let cursor: string | null = null;
  let author: string | null | undefined;
  const reviews: ReviewNode[] = [];
  for (let page = 0; page < REVIEWS_MAX_PAGES; page += 1) {
    const args = [
      "api", "graphql",
      "-f", `query=${APPROVAL_QUERY}`,
      "-F", `owner=${owner}`,
      "-F", `repo=${repo}`,
      "-F", `number=${number}`,
    ];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    const res = await runGh(args, undefined);
    if (!res.ok) {
      return { approved: false, error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
    }
    let data: {
      data?: {
        repository?: {
          pullRequest?: {
            author?: { login?: string | null } | null;
            reviews?: {
              nodes?: unknown;
              pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
            } | null;
          } | null;
        } | null;
      };
      errors?: unknown;
    };
    try {
      data = JSON.parse(res.stdout) as typeof data;
    } catch {
      return { approved: false, error: "gh api graphql returned non-JSON output" };
    }
    if (typeof data !== "object" || data === null) {
      return { approved: false, error: "gh api graphql returned an unexpected response" };
    }
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const messages = data.errors.map((e) => (e as { message?: unknown } | null)?.message ?? "unknown");
      return { approved: false, error: messages.join("; ").slice(0, 300) };
    }
    const pr = data.data?.repository?.pullRequest;
    if (!pr) {
      return { approved: false, error: "PR not found (null pullRequest)" };
    }
    if (author === undefined) {
      author = pr.author?.login ?? null;
      if (!author) {
        return { approved: false, error: "could not read the PR author login, so self-approval cannot be ruled out" };
      }
    }
    const nodes = pr.reviews?.nodes;
    if (!Array.isArray(nodes)) {
      return { approved: false, error: "gh api graphql returned no reviews list" };
    }
    for (const node of nodes) {
      if (typeof node !== "object" || node === null) {
        return { approved: false, error: "gh api graphql returned a malformed review entry" };
      }
      reviews.push(node as ReviewNode);
    }
    const pageInfo = pr.reviews?.pageInfo;
    if (!pageInfo || typeof pageInfo.hasNextPage !== "boolean") {
      return { approved: false, error: "gh api graphql returned no page info for reviews" };
    }
    if (!pageInfo.hasNextPage) break;
    if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor.length === 0) {
      return { approved: false, error: "gh api graphql returned hasNextPage without an endCursor" };
    }
    if (page === REVIEWS_MAX_PAGES - 1) {
      return { approved: false, error: "too many reviews to verify (>1000); cannot establish an approval" };
    }
    cursor = pageInfo.endCursor;
  }
  // Evaluate the reviewer's CURRENT state, not the first APPROVED node in
  // history: a reviewer who approved and then requested changes (or whose
  // approval was dismissed) has not approved the current head. Only a
  // decisive state (APPROVED, CHANGES_REQUESTED, DISMISSED) supersedes an
  // earlier one; a COMMENTED or PENDING review is not a verdict and leaves
  // the standing approval in place, the way GitHub's own review state does.
  const DECISIVE_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
  const latestByReviewer = new Map<string, ReviewNode>();
  const order: string[] = [];
  for (const review of reviews) {
    const login = review.author?.login ?? null;
    if (!login) continue;
    if (!DECISIVE_STATES.has(review.state ?? "")) continue;
    // A decisive review with no usable timestamp cannot be ordered against
    // the reviewer's other reviews. Scoring it as the oldest would let an
    // earlier APPROVED survive a later CHANGES_REQUESTED, so the whole read
    // fails closed instead of guessing the order.
    if (typeof review.submittedAt !== "string" || Number.isNaN(Date.parse(review.submittedAt))) {
      return { approved: false, error: "gh api graphql returned a decisive review without a usable submittedAt" };
    }
    const previous = latestByReviewer.get(login);
    if (!previous) order.push(login);
    else if (reviewTime(review) < reviewTime(previous)) continue;
    latestByReviewer.set(login, review);
  }
  for (const login of order) {
    const review = latestByReviewer.get(login);
    if (!review) continue;
    if (review.state !== "APPROVED") continue; // Superseded by a later review.
    if (login === author) continue; // An author does not approve their own change.
    if (!HUMAN_ASSOCIATIONS.has(review.authorAssociation ?? "")) continue; // Not a human collaborator.
    // A bot or app account can carry OWNER/MEMBER association; only a
    // User actor is a person.
    if (review.author?.__typename !== "User") continue;
    if ((review.commit?.oid ?? null) !== headOid) continue; // Approved older code.
    return { approved: true, approver: login };
  }
  return { approved: false };
}

/** The time a review was submitted, or 0 when the API did not say. */
function reviewTime(review: ReviewNode): number {
  if (typeof review.submittedAt !== "string") return 0;
  const parsed = Date.parse(review.submittedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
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
  /** True when the refusal is a failed lookup, not a missing approval. */
  lookupError?: boolean;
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
      lookupError: true,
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
      lookupError: true,
      reason: `could not read the human approval for this UI change: ${approval.error}`,
    };
  }
  if (!approval.approved) {
    return {
      allow: false,
      uiSurface: true,
      paths,
      reason:
        `this PR changes a UI surface (${paths.slice(0, 3).map(safePathForDisplay).join(", ")}), so it needs an explicit human approval: ` +
        `an APPROVED review from a repository collaborator, on this exact head commit (${headOid ?? "unknown"}), ` +
        `from someone other than the author. Ask a repository owner or member to approve the PR on GitHub, then retry the merge`,
    };
  }
  return { allow: true, uiSurface: true, paths, approver: approval.approver };
}

export { hasUiSurface };
