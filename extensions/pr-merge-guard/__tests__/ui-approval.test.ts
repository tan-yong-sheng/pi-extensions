import { describe, expect, it } from "bun:test";
import {
  checkUiSurfaceApproval,
  fetchHumanApproval,
  fetchPrFiles,
  hasUiSurface,
  isUiSurfacePath,
  uiSurfacePaths,
} from "../index.ts";
import type { GhResult, GhRunner } from "../index.ts";
import { isPrMetadataCall } from "./helpers.ts";

function ghOk(stdout: string): GhResult {
  return { ok: true, code: 0, stdout, stderr: "" };
}

const FILES_NO_UI = JSON.stringify([[{ filename: "extensions/task-orchestrator/peer/service.ts" }]]);
const FILES_UI = JSON.stringify([
  [
    { filename: "extensions/task-orchestrator/ui/message-section.ts" },
    { filename: "extensions/task-orchestrator/peer/service.ts" },
  ],
]);

function reviewsJson(
  reviews: unknown[],
  author = "someone",
  pageInfo: unknown = { hasNextPage: false, endCursor: null },
): string {
  return JSON.stringify({
    data: { repository: { pullRequest: { author: { login: author }, reviews: { nodes: reviews, pageInfo } } } },
  });
}


/**
 * Wrap a runner so the PR-metadata read (the changed-file count) is
 * answered, and the wrapped runner answers everything else.
 */
function withMeta(count: number, inner: GhRunner): GhRunner {
  return async (args, env) => {
    if (isPrMetadataCall(args)) return ghOk(JSON.stringify({ changed_files: count }));
    return inner(args, env);
  };
}

function review(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: "APPROVED",
    submittedAt: "2026-01-01T00:00:00Z",
    commit: { oid: "head1" },
    author: { login: "owner", __typename: "User" },
    authorAssociation: "OWNER",
    ...overrides,
  };
}

describe("isUiSurfacePath", () => {
  it("treats a UI directory as a surface whatever the extension", () => {
    expect(isUiSurfacePath("extensions/task-orchestrator/ui/message-section.ts")).toBe(true);
    expect(isUiSurfacePath("extensions/task-orchestrator/ui/message-section.test.ts")).toBe(true);
    expect(isUiSurfacePath("app/components/Button.tsx")).toBe(true);
    expect(isUiSurfacePath("web/styles/main.css")).toBe(true);
  });

  it("treats a component extension outside a UI directory as a surface", () => {
    expect(isUiSurfacePath("web/Button.tsx")).toBe(true);
    expect(isUiSurfacePath("web/widget.jsx")).toBe(true);
    expect(isUiSurfacePath("web/main.css")).toBe(true);
    expect(isUiSurfacePath("web/app.vue")).toBe(true);
    expect(isUiSurfacePath("web/app.svelte")).toBe(true);
  });

  it("does not treat plain source or markdown as a surface", () => {
    expect(isUiSurfacePath("extensions/task-orchestrator/peer/service.ts")).toBe(false);
    expect(isUiSurfacePath("extensions/lib/pr-snapshot.ts")).toBe(false);
    expect(isUiSurfacePath("README.md")).toBe(false);
    expect(isUiSurfacePath("docs/spec.html")).toBe(false);
  });

  it("matches directory segments case-insensitively but not as substrings", () => {
    expect(isUiSurfacePath("web/Button.TSX")).toBe(true);
    expect(isUiSurfacePath("UI/foo.ts")).toBe(true);
    expect(isUiSurfacePath("src/uikit/foo.ts")).toBe(false);
    expect(isUiSurfacePath("src/guide/foo.ts")).toBe(false);
  });

  it("classifies the remaining UI directory segments and stylesheet extensions", () => {
    expect(isUiSurfacePath("app/views/page.ts")).toBe(true);
    expect(isUiSurfacePath("app/templates/mail.html")).toBe(true);
    expect(isUiSurfacePath("app/css/base.css")).toBe(true);
    expect(isUiSurfacePath("app/css/base.scss")).toBe(true);
    expect(isUiSurfacePath("app/css/base.less")).toBe(true);
  });

  it("applies each documentation prefix on its own", () => {
    expect(isUiSurfacePath("docs/spec.html")).toBe(false);
    expect(isUiSurfacePath("specs/spec.html")).toBe(false);
    expect(isUiSurfacePath("doc/spec.html")).toBe(false);
    expect(isUiSurfacePath("src/docs/spec.html")).toBe(false);
  });

  it("resolves traversal segments before classifying", () => {
    expect(isUiSurfacePath("docs/../src/app.html")).toBe(true);
    expect(isUiSurfacePath("src/../src/app.html")).toBe(true);
    expect(isUiSurfacePath("src/../docs/spec.html")).toBe(false);
  });

  it("classifies a file list and reports the matching paths", () => {
    expect(uiSurfacePaths(["a/ui/x.ts", "b/y.ts"])).toEqual(["a/ui/x.ts"]);
    expect(hasUiSurface(["a/ui/x.ts", "b/y.ts"])).toBe(true);
    expect(hasUiSurface(["b/y.ts"])).toBe(false);
  });
});

describe("fetchPrFiles", () => {
  it("reads a slurped page list and a bare page array", async () => {
    const slurped: GhRunner = async () => ghOk(FILES_UI);
    expect(await fetchPrFiles("o", "r", 1, withMeta(2, slurped))).toEqual({
      files: ["extensions/task-orchestrator/ui/message-section.ts", "extensions/task-orchestrator/peer/service.ts"],
    });
    const bare: GhRunner = async () => ghOk(JSON.stringify([{ filename: "a/ui/x.ts" }]));
    expect(await fetchPrFiles("o", "r", 1, withMeta(1, bare))).toEqual({ files: ["a/ui/x.ts"] });
  });

  it("fails closed on a malformed response instead of reading it as no UI files", async () => {
    for (const stdout of [
      JSON.stringify({ not: "an array" }),
      JSON.stringify([[{ noFilename: true }]]),
      JSON.stringify([null]),
      JSON.stringify([["not-an-object"]]),
      JSON.stringify("null"),
      "null",
      JSON.stringify([]),
    ]) {
      const runner: GhRunner = async () => ghOk(stdout);
      const result = await fetchPrFiles("o", "r", 1, withMeta(1, runner));
      expect("error" in result).toBe(true);
    }
  });

  it("reads every page of a multi-page file list", async () => {
    const runner: GhRunner = async () =>
      ghOk(JSON.stringify([[{ filename: "a/peer/service.ts" }], [{ filename: "a/ui/x.ts" }]]));
    const result = await fetchPrFiles("o", "r", 1, withMeta(2, runner));
    expect(result).toEqual({ files: ["a/peer/service.ts", "a/ui/x.ts"] });
  });

  it("fails closed when the file list is shorter than the changed-file count", async () => {
    // The endpoint caps at 3000 files; a short list means the read was
    // truncated and a later UI change could be hiding behind the cap.
    const runner: GhRunner = async () => ghOk(FILES_UI);
    const result = await fetchPrFiles("o", "r", 1, withMeta(9, runner));
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("incomplete");
  });

  it("fails closed when the PR changes more files than the endpoint returns", async () => {
    const runner: GhRunner = async () => ghOk(FILES_UI);
    const result = await fetchPrFiles("o", "r", 1, withMeta(3001, runner));
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("3000");
  });

  it("fails closed when the changed-file count cannot be read", async () => {
    const runner: GhRunner = async (args) =>
      isPrMetadataCall(args) ? ghOk(JSON.stringify({ no_count: true })) : ghOk(FILES_UI);
    const result = await fetchPrFiles("o", "r", 1, runner);
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toContain("changed_files");
  });
});

describe("fetchHumanApproval", () => {
  const head = "head1";

  it("accepts an approval by a collaborator on the same head", async () => {
    const runner: GhRunner = async () => ghOk(reviewsJson([review()]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(true);
    expect(result.approver).toBe("owner");
  });

  it("accepts a MEMBER approval on the same head", async () => {
    const runner: GhRunner = async () =>
      ghOk(reviewsJson([review({ author: { login: "member", __typename: "User" }, authorAssociation: "MEMBER" })]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(true);
    expect(result.approver).toBe("member");
  });

  it("rejects an approval by a non-collaborator", async () => {
    const runner: GhRunner = async () =>
      ghOk(reviewsJson([review({ author: { login: "someone", __typename: "User" }, authorAssociation: "NONE" })]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("rejects approvals from associations that are not OWNER or MEMBER", async () => {
    for (const association of ["COLLABORATOR", "CONTRIBUTOR", undefined, null]) {
      const runner: GhRunner = async () =>
        ghOk(
          reviewsJson([
            review({ author: { login: "someone", __typename: "User" }, authorAssociation: association }),
          ]),
        );
      const result = await fetchHumanApproval("o", "r", 1, head, runner);
      expect(result.approved).toBe(false);
      expect(result.error).toBeUndefined();
    }
  });

  it("uses the reviewer's latest state, so a later CHANGES_REQUESTED wins", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          review({ submittedAt: "2026-01-01T00:00:00Z" }),
          review({
            state: "CHANGES_REQUESTED",
            submittedAt: "2026-01-02T00:00:00Z",
          }),
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("fails closed on a decisive review with no usable submittedAt", async () => {
    // An unordered decisive review cannot be placed against the reviewer's
    // other reviews. Scoring it as the oldest would let an earlier APPROVED
    // survive a later CHANGES_REQUESTED.
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          review({ submittedAt: "2026-01-01T00:00:00Z" }),
          review({ state: "CHANGES_REQUESTED", submittedAt: null }),
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("submittedAt");
  });

  it("ignores a dismissed approval", async () => {
    const runner: GhRunner = async () => ghOk(reviewsJson([review({ state: "DISMISSED" })]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toBeUndefined();
  });

  it("accepts an approval that was not superseded by a decisive review", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          review({ submittedAt: "2026-01-01T00:00:00Z" }),
          review({ state: "COMMENTED", submittedAt: "2026-01-02T00:00:00Z" }),
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(true);
    expect(result.approver).toBe("owner");
  });

  it("rejects an approval by a bot or app account even with OWNER association", async () => {
    const runner: GhRunner = async () =>
      ghOk(reviewsJson([review({ author: { login: "release-bot", __typename: "Bot" }, authorAssociation: "OWNER" })]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
  });

  it("rejects an approval on older code", async () => {
    const runner: GhRunner = async () => ghOk(reviewsJson([review({ commit: { oid: "old" } })]));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
  });

  it("rejects an author approving their own change", async () => {
    const runner: GhRunner = async () =>
      ghOk(reviewsJson([review({ author: { login: "author", __typename: "User" } })], "author"));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
  });

  it("follows the cursor to a later page of reviews", async () => {
    const seen: string[][] = [];
    const runner: GhRunner = async (args) => {
      seen.push(args);
      if (args.some((a) => a === "cursor=c1")) return ghOk(reviewsJson([review()]));
      return ghOk(reviewsJson([], "someone", { hasNextPage: true, endCursor: "c1" }));
    };
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("fails closed when reviews keep paging past the cap", async () => {
    const runner: GhRunner = async () =>
      ghOk(reviewsJson([], "someone", { hasNextPage: true, endCursor: "next" }));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("too many reviews");
  });

  it("fails closed when the head is unknown", async () => {
    const runner: GhRunner = async () => ghOk(reviewsJson([]));
    const result = await fetchHumanApproval("o", "r", 1, null, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("head commit");
  });

  it("fails closed when the read fails", async () => {
    const runner: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "boom" });
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("boom");
  });

  it("fails closed on non-JSON output", async () => {
    const runner: GhRunner = async () => ghOk("not json");
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("non-JSON");
  });

  it("fails closed on a missing author or malformed review shapes", async () => {
    const noAuthor: GhRunner = async () =>
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [] } } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noAuthor)).error).toContain("author");
    const noNodes: GhRunner = async () =>
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { author: { login: "a" }, reviews: {} } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noNodes)).error).toContain("reviews list");
    const nullNode: GhRunner = async () =>
      ghOk(reviewsJson([null]));
    expect((await fetchHumanApproval("o", "r", 1, head, nullNode)).error).toContain("malformed review");
    const noPageInfo: GhRunner = async () =>
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { author: { login: "a" }, reviews: { nodes: [] } } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noPageInfo)).error).toContain("page info");
  });
});

describe("checkUiSurfaceApproval", () => {
  const head = "head1";

  it("allows a PR that touches no UI surface", async () => {
    const runner: GhRunner = async () => ghOk(FILES_NO_UI);
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(1, runner));
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
  });

  it("refuses a UI PR without a human approval", async () => {
    const runner: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI) : ghOk(reviewsJson([]));
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(2, runner));
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.lookupError).toBeUndefined();
    expect(result.reason).toContain("human approval");
  });

  it("allows a UI PR with a collaborator approval on the head", async () => {
    const runner: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI) : ghOk(reviewsJson([review()]));
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(2, runner));
    expect(result.allow).toBe(true);
    expect(result.approver).toBe("owner");
  });

  it("marks a failed read as a lookup error, not a missing approval", async () => {
    const runner: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "denied" });
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(1, runner));
    expect(result.allow).toBe(false);
    expect(result.lookupError).toBe(true);
    expect(result.reason).toContain("changed files");
  });

  it("marks a malformed files response as a lookup error", async () => {
    const runner: GhRunner = async () => ghOk(JSON.stringify({ unexpected: true }));
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(1, runner));
    expect(result.allow).toBe(false);
    expect(result.lookupError).toBe(true);
  });

  it("marks a failed review read as a lookup error, not a missing approval", async () => {
    const failing: GhRunner = async (args) =>
      args.join(" ").includes("/files")
        ? ghOk(FILES_UI)
        : { ok: false, code: 1, stdout: "", stderr: "denied" };
    const failed = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(2, failing));
    expect(failed.allow).toBe(false);
    expect(failed.lookupError).toBe(true);
    expect(failed.reason).toContain("human approval");

    const notJson: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI) : ghOk("not json");
    const broken = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(2, notJson));
    expect(broken.allow).toBe(false);
    expect(broken.lookupError).toBe(true);
  });

  it("reports the UI paths it found", async () => {
    const runner: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI) : ghOk(reviewsJson([]));
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(2, runner));
    expect(result.uiSurface).toBe(true);
    expect(result.paths).toEqual(["extensions/task-orchestrator/ui/message-section.ts"]);
  });
});
