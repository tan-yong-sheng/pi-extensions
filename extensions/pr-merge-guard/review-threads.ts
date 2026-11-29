import type { GhRunner } from "../lib/pr-snapshot.ts";
import { THREADS_MAX_PAGES, THREADS_PAGE } from "../lib/pr-snapshot.ts";

// ---------------------------------------------------------------------------
// Review-thread inspection and resolution
// ---------------------------------------------------------------------------

/**
 * One review thread, with enough context for the agent to judge whether the
 * concern is actually fixed before resolving it. `id` is the GraphQL node id
 * that `resolveReviewThread` and `addPullRequestReviewThreadReply` take.
 */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: { author: string | null; body: string; createdAt: string | null }[];
}

export interface ThreadListResult {
  threads?: ReviewThread[];
  error?: string;
  /** More threads exist than THREADS_MAX_PAGES * THREADS_PAGE. */
  truncated?: boolean;
}

interface ThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string | null;
  line?: number | null;
  comments?: {
    nodes?: { author?: { login?: string | null } | null; body?: string | null; createdAt?: string | null }[];
  } | null;
}

const THREAD_LIST_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
  `reviewThreads(first:${THREADS_PAGE},after:$cursor){` +
  "nodes{id isResolved isOutdated path line comments(first:3){nodes{author{login} body createdAt}}}" +
  "pageInfo{hasNextPage endCursor}}" +
  "}}}";

const RESOLVE_THREAD_MUTATION =
  "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}";

const REPLY_THREAD_MUTATION =
  "mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id}}}";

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

const THREAD_PR_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequestReviewThread{pullRequest{number repository{nameWithOwner}}}}}";

/**
 * Which pull request a review thread belongs to. A thread id from one PR would
 * otherwise close or answer a conversation on another PR.
 */
export async function threadPullRequest(
  threadId: string,
  runGh: GhRunner,
): Promise<{ owner?: string; repo?: string; number?: number; error?: string }> {
  const res = await runGh(
    ["api", "graphql", "-f", `query=${THREAD_PR_QUERY}`, "-F", `id=${threadId}`],
    undefined,
  );
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: {
      node?: {
        pullRequest?: { number?: number; repository?: { nameWithOwner?: string } };
      } | null;
    };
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
  const pr = data.data?.node?.pullRequest;
  const nameWithOwner = pr?.repository?.nameWithOwner;
  const number = pr?.number;
  if (typeof nameWithOwner !== "string" || typeof number !== "number") {
    return { error: "no review thread has that id" };
  }
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0) return { error: `unexpected repository name "${nameWithOwner}"` };
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}

/** Refuse a thread id that belongs to a different pull request. */
export async function checkThreadOwnership(
  threadId: string,
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<string | undefined> {
  const ownerPr = await threadPullRequest(threadId, runGh);
  if (ownerPr.error) {
    return `could not verify that thread ${threadId} belongs to ${owner}/${repo}#${number}: ${ownerPr.error}`;
  }
  // GitHub owner and repository names are case-insensitive.
  if (
    ownerPr.owner?.toLowerCase() !== owner.toLowerCase() ||
    ownerPr.repo?.toLowerCase() !== repo.toLowerCase() ||
    ownerPr.number !== number
  ) {
    return `thread ${threadId} belongs to ${ownerPr.owner}/${ownerPr.repo}#${ownerPr.number}, not ${owner}/${repo}#${number}`;
  }
  return undefined;
}

/** List every review thread on a PR, paginated. Exported for tests. */
export async function fetchReviewThreads(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<ThreadListResult> {
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < THREADS_MAX_PAGES; page++) {
    const args = [
      "api", "graphql",
      "-f", `query=${THREAD_LIST_QUERY}`,
      "-F", `owner=${owner}`,
      "-F", `repo=${repo}`,
      "-F", `number=${number}`,
    ];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    const res = await runGh(args, undefined);
    if (!res.ok) {
      return { error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
    }
    let data: {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: ThreadNode[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            } | null;
          } | null;
        } | null;
      };
      errors?: { message?: string }[];
    };
    try {
      data = JSON.parse(res.stdout) as typeof data;
    } catch {
      return { error: "gh api graphql returned non-JSON output" };
    }
    if (data.errors && data.errors.length > 0) {
      return { error: `gh api graphql error: ${data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300)}` };
    }
    const conn = data.data?.repository?.pullRequest?.reviewThreads;
    for (const node of conn?.nodes ?? []) {
      if (typeof node.id !== "string" || node.id.length === 0) continue;
      threads.push({
        id: node.id,
        isResolved: node.isResolved === true,
        isOutdated: node.isOutdated === true,
        path: node.path ?? null,
        line: typeof node.line === "number" ? node.line : null,
        comments: (node.comments?.nodes ?? []).map((c) => ({
          author: c.author?.login ?? null,
          body: typeof c.body === "string" ? c.body : "",
          createdAt: c.createdAt ?? null,
        })),
      });
    }
    const pageInfo = conn?.pageInfo;
    if (!pageInfo?.hasNextPage) return { threads, truncated: false };
    cursor = pageInfo.endCursor ?? null;
    if (cursor === null) return { threads, truncated: true };
  }
  return { threads, truncated: true };
}

export interface GraphqlResult {
  ok: boolean;
  error?: string;
  data?: Record<string, unknown> | null;
}

/** Run a GraphQL mutation whose variables are all strings, passed with `-f`. */
async function runGraphqlMutation(query: string, fields: string[], runGh: GhRunner): Promise<GraphqlResult> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const field of fields) args.push("-f", field);
  const res = await runGh(args, undefined);
  if (!res.ok) {
    return { ok: false, error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: { data?: Record<string, unknown> | null; errors?: { message?: string }[] };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { ok: false, error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { ok: false, error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  return { ok: true, data: data.data ?? null };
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

/** Mark one review thread resolved. Fails unless GitHub reports isResolved=true. */
export async function resolveReviewThread(threadId: string, runGh: GhRunner): Promise<GraphqlResult> {
  const result = await runGraphqlMutation(RESOLVE_THREAD_MUTATION, [`threadId=${threadId}`], runGh);
  if (!result.ok) return result;
  const thread = (result.data?.resolveReviewThread as { thread?: { isResolved?: boolean } } | undefined)?.thread;
  if (thread?.isResolved !== true) {
    return { ok: false, error: "resolveReviewThread did not report isResolved=true", data: result.data };
  }
  return result;
}

/** Post a reply on a review thread without resolving it. */
export async function replyToReviewThread(threadId: string, body: string, runGh: GhRunner): Promise<GraphqlResult> {
  return runGraphqlMutation(REPLY_THREAD_MUTATION, [`threadId=${threadId}`, `body=${body}`], runGh);
}

