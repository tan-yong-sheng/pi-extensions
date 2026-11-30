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

