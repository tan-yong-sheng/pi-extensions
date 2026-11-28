import type { PrSnapshot } from "../index.ts";

export const cwd = "/sess";

// The resolve/reply paths ask which PR a thread belongs to before touching it.
export const THREAD_PR_JSON = JSON.stringify({
  data: { node: { pullRequest: { number: 7, repository: { nameWithOwner: "o/r" } } } },
});

export function isThreadLookup(args: string[]): boolean {
  return args.some((a) => a.includes("PullRequestReviewThread"));
}

export function baseSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    number: 132,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    headRefOid: "abc123",
    url: "https://github.com/tan-yong-sheng/pi-extensions/pull/132",
    rollupState: "SUCCESS",
    unresolvedThreads: 0,
    threadsTruncated: false,
    ...overrides,
  };
}

export function fakePi() {
  const tools: {
    name: string;
    execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details?: unknown; isError?: boolean }>;
  }[] = [];
  const handlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = [];
  const named: Record<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]> = {};
  const pi = {
    registerTool: (t: (typeof tools)[number]) => tools.push(t),
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      if (name === "tool_call") handlers.push(fn);
      (named[name] ??= []).push(fn);
    },
  };
  return { tools, handlers, named, pi: pi as never };
}

