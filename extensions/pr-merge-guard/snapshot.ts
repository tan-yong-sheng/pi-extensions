import type { MergeTarget, PrSnapshot } from "./types.ts";
import { parsePrUrl } from "./command-target.ts";
import type { GhRunner } from "./gh-runner.ts";

// ---------------------------------------------------------------------------
// Resolution + fetching
// ---------------------------------------------------------------------------

export interface ResolvedPr {
  owner: string;
  repo: string;
  number: number;
}

export function parseRepoOverride(s: string): { owner: string; repo: string } | null {
  const parts = s.split("/").filter((p) => p.length > 0);
  if (parts.length === 2) return { owner: parts[0], repo: parts[1] };
  if (parts.length === 3) return { owner: parts[1], repo: parts[2] };
  return null;
}

export async function resolveViaPrView(target: MergeTarget, runGh: GhRunner): Promise<ResolvedPr | { error: string }> {
  const args = ["pr", "view"];
  if (target.selector !== undefined) args.push(target.selector);
  args.push("--json", "number,url");
  if (target.repoOverride) args.push("-R", target.repoOverride);
  const res = await runGh(args, target.cwd);
  if (!res.ok) {
    return { error: `gh pr view failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
  }
  let data: { number?: unknown; url?: unknown };
  try {
    data = JSON.parse(res.stdout) as { number?: unknown; url?: unknown };
  } catch {
    return { error: "gh pr view returned non-JSON output" };
  }
  const number = Number(data.number);
  const url = typeof data.url === "string" ? data.url : "";
  const parsed = parsePrUrl(url);
  if (!Number.isInteger(number) || number <= 0 || !parsed) {
    return { error: "could not resolve PR number/repo from gh pr view output" };
  }
  return { owner: parsed.owner, repo: parsed.repo, number };
}

export const THREADS_PAGE = 100;
export const THREADS_MAX_PAGES = 10; // 1000-thread cap, matching @henryqw/pi-pr

export interface SnapshotResult {
  snapshot?: PrSnapshot;
  error?: string;
}

/** Fetch a PR snapshot (fields + rollup + paginated unresolved-thread count). Exported for tests. */
export async function fetchSnapshot(owner: string, repo: string, number: number, runGh: GhRunner): Promise<SnapshotResult> {
  let cursor: string | null = null;
  let unresolved = 0;
  let truncated = false;
  let baseFields: Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated"> | null = null;

  for (let page = 0; page < THREADS_MAX_PAGES; page++) {
    const query =
      "query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
      "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
      "number state isDraft mergeable mergeStateStatus reviewDecision headRefOid url " +
      "statusCheckRollup{state} " +
      `reviewThreads(first:${THREADS_PAGE},after:$cursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}` +
      "}}}";
    const args = [
      "api", "graphql",
      "-f", `query=${query}`,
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
            number?: number; state?: string; isDraft?: boolean;
            mergeable?: string | null; mergeStateStatus?: string | null;
            reviewDecision?: string | null; headRefOid?: string | null; url?: string;
            statusCheckRollup?: { state?: string | null } | null;
            reviewThreads?: {
              nodes?: { isResolved?: boolean }[];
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
      return { error: `GitHub GraphQL error: ${(data.errors[0]?.message ?? "unknown").slice(0, 300)}` };
    }
    const pr = data.data?.repository?.pullRequest;
    if (!pr) return { error: "PR not found (null pullRequest)" };
    if (baseFields === null) {
      baseFields = {
        number: Number(pr.number ?? number),
        state: String(pr.state ?? ""),
        isDraft: Boolean(pr.isDraft),
        mergeable: pr.mergeable ?? null,
        mergeStateStatus: pr.mergeStateStatus ?? null,
        reviewDecision: pr.reviewDecision ?? null,
        headRefOid: pr.headRefOid ?? null,
        url: String(pr.url ?? ""),
        rollupState: pr.statusCheckRollup?.state ?? null,
      };
    }
    const threads = pr.reviewThreads;
    const nodes = threads?.nodes ?? [];
    for (const n of nodes) if (n.isResolved === false) unresolved++;
    const pageInfo = threads?.pageInfo;
    if (!pageInfo?.hasNextPage) {
      return { snapshot: { ...baseFields, unresolvedThreads: unresolved, threadsTruncated: false } };
    }
    cursor = pageInfo.endCursor ?? null;
    if (cursor === null) {
      truncated = true;
      break;
    }
  }
  // Exhausted max pages with more threads remaining.
  truncated = true;
  return { snapshot: { ...(baseFields as Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated">), unresolvedThreads: unresolved, threadsTruncated: true } };
}

