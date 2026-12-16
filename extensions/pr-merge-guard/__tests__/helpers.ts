import type { PrSnapshot } from "../index.ts";

export const cwd = "/sess";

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

/** The PR metadata the guard reads to check the changed-file count. */
export function changedFiles(count: number): string {
  return JSON.stringify({ number: 132, changed_files: count });
}

/** Plain source text for the executable-source content read. */
export function blobJson(text: string | null): string {
  const repository: Record<string, { text: string } | null> = {};
  for (let i = 0; i < 20; i += 1) repository[`f${i}`] = text === null ? null : { text };
  return JSON.stringify({ data: { repository } });
}

/**
 * True when the gh call is the pull-request metadata read: `api
 * repos/<owner>/<repo>/pulls/<number>`, with no further path segment.
 */
export function isPrMetadataCall(args: readonly string[]): boolean {
  return /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(args[1] ?? "");
}

export function fakePi() {
  const handlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = [];
  const named: Record<string, ((event: unknown, ctx: unknown) => Promise<unknown>)[]> = {};
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      if (name === "tool_call") handlers.push(fn);
      (named[name] ??= []).push(fn);
    },
  };
  return { handlers, named, pi: pi as never };
}

