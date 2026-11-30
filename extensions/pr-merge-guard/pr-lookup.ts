import type { GhRunner } from "../lib/pr-snapshot.ts";

// ---------------------------------------------------------------------------
// Pull-request identity lookups
//
// The merge guard needs two facts about a pull request: where it lives
// (owner/repo/number) and the exact head commit it validated. Listing,
// answering and closing review threads is not the guard's job: it ships as
// the `pr-review-threads` agent skill, so the agent resolves threads with
// one implementation instead of a tool surface and a script.
// ---------------------------------------------------------------------------

const HEAD_OID_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){headRefOid}}}";

const NODE_PR_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequest{number repository{nameWithOwner}}}}";

/** Resolve a PullRequest node id to its repository and number. */
export async function fetchPullRequestById(
  id: string,
  runGh: GhRunner,
): Promise<{ owner?: string; repo?: string; number?: number; error?: string }> {
  const res = await runGh(
    ["api", "graphql", "-f", `query=${NODE_PR_QUERY}`, "-F", `id=${id}`],
    undefined,
  );
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: { node?: { number?: number; repository?: { nameWithOwner?: string } } | null };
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
  const node = data.data?.node;
  const nameWithOwner = node?.repository?.nameWithOwner;
  const number = node?.number;
  if (typeof nameWithOwner !== "string" || typeof number !== "number") {
    return { error: "no pull request has that id" };
  }
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0) return { error: `unexpected repository name "${nameWithOwner}"` };
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}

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
