import { describe, expect, it } from "bun:test";
import {
  checkUiSurfaceApproval,
  fetchHumanApproval,
  fetchPrFiles,
  hasUiSurface,
  isExecutableSourcePath,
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
    data: {
      repository: {
        pullRequest: {
          author: { login: author },
          latestOpinionatedReviews: { nodes: reviews, pageInfo },
        },
      },
    },
  });
}

/**
 * Answer a batched blob-content query. Every alias f0..f19 gets the same
 * text, which is enough for the single-read and same-text cases; a test that
 * needs different text per path inspects the query itself.
 */
function blobJson(text: string | null): string {
  const repository: Record<string, { text: string } | null> = {};
  for (let i = 0; i < 20; i += 1) repository[`f${i}`] = text === null ? null : { text };
  return JSON.stringify({ data: { repository } });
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

/** The same, with the PR base commit the rename/deletion reads need. */
function withMetaBase(count: number, base: string, inner: GhRunner): GhRunner {
  return async (args, env) => {
    if (isPrMetadataCall(args)) {
      return ghOk(JSON.stringify({ changed_files: count, base: { sha: base } }));
    }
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

  it("treats a dotfile as a config file, not as an unknown extension", () => {
    // A leading dot is not an extension separator: `.gitignore` has no
    // extension, so it must not be gated as an unknown file type.
    expect(isUiSurfacePath(".gitignore")).toBe(false);
    expect(isUiSurfacePath(".prettierrc")).toBe(false);
    expect(isUiSurfacePath("extensions/.editorconfig")).toBe(false);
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
    expect(isUiSurfacePath("extensions/docs/spec.html")).toBe(false);
    expect(isUiSurfacePath("extensions/docs/adr/spec.html")).toBe(false);
    expect(isUiSurfacePath("extensions/task-orchestrator/docs/specs/subagent-control-channel-visual.html")).toBe(false);
  });

  it("treats a documentation directory inside another root as a shipped page", () => {
    // The directory name is not evidence: `src/docs/settings.html` is a page
    // that ships, so it waits for the approval like any other surface.
    expect(isUiSurfacePath("src/docs/spec.html")).toBe(true);
    expect(isUiSurfacePath("web/docs/settings.html")).toBe(true);
    expect(isUiSurfacePath("extensions/lib/docs/spec.html")).toBe(true);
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

describe("isExecutableSourcePath", () => {
  it("recognizes executable source and nothing else", () => {
    expect(isExecutableSourcePath("a/b.ts")).toBe(true);
    expect(isExecutableSourcePath("a/b.js")).toBe(true);
    expect(isExecutableSourcePath("a/b.mjs")).toBe(true);
    expect(isExecutableSourcePath("a/b.cjs")).toBe(true);
    expect(isExecutableSourcePath("a/b.tsx")).toBe(false);
    expect(isExecutableSourcePath("a/b.md")).toBe(false);
    expect(isExecutableSourcePath("a/b")).toBe(false);
  });
});

describe("fetchPrFiles", () => {
  it("reads a slurped page list and a bare page array", async () => {
    const slurped: GhRunner = async () => ghOk(FILES_UI);
    expect(await fetchPrFiles("o", "r", 1, withMeta(2, slurped))).toEqual({
      files: ["extensions/task-orchestrator/ui/message-section.ts", "extensions/task-orchestrator/peer/service.ts"],
      previousFiles: [],
      deletedFiles: [],
      modifiedFiles: [],
      baseOid: null,
    });
    const bare: GhRunner = async () => ghOk(JSON.stringify([{ filename: "a/ui/x.ts" }]));
    expect(await fetchPrFiles("o", "r", 1, withMeta(1, bare))).toEqual({
      files: ["a/ui/x.ts"],
      previousFiles: [],
      deletedFiles: [],
      modifiedFiles: [],
      baseOid: null,
    });
  });

  it("fails closed on a malformed previous filename", async () => {
    const runner: GhRunner = async () =>
      ghOk(JSON.stringify([[{ filename: "a/b.ts", previous_filename: 42 }]]));
    const result = await fetchPrFiles("o", "r", 1, withMeta(1, runner));
    expect("error" in result).toBe(true);
  });

  it("records a deleted file so its old content is read at the base", async () => {
    const runner: GhRunner = async () =>
      ghOk(JSON.stringify([[{ filename: "a/b.ts", status: "removed" }]]));
    const result = await fetchPrFiles("o", "r", 1, withMeta(1, runner));
    expect(result).toEqual({
      files: ["a/b.ts"],
      previousFiles: [],
      deletedFiles: ["a/b.ts"],
      modifiedFiles: [],
      baseOid: null,
    });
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
    expect(result).toEqual({ files: ["a/peer/service.ts", "a/ui/x.ts"], previousFiles: [], deletedFiles: [], modifiedFiles: [], baseOid: null });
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

  it("fails closed when reviewers keep paging past the cap", async () => {
    let page = 0;
    const runner: GhRunner = async () => {
      page += 1;
      return ghOk(reviewsJson([], "someone", { hasNextPage: true, endCursor: `c${page}` }));
    };
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("could not finish reading the reviewers");
  });

  it("fails closed when the review cursor does not advance", async () => {
    const runner: GhRunner = async (args) =>
      args.some((a) => a === "cursor=c1")
        ? ghOk(reviewsJson([], "someone", { hasNextPage: true, endCursor: "c1" }))
        : ghOk(reviewsJson([], "someone", { hasNextPage: true, endCursor: "c1" }));
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
    expect(result.error).toContain("non-advancing");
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
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { latestOpinionatedReviews: { nodes: [] } } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noAuthor)).error).toContain("author");
    const noNodes: GhRunner = async () =>
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { author: { login: "a" }, latestOpinionatedReviews: {} } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noNodes)).error).toContain("reviews list");
    const nullNode: GhRunner = async () =>
      ghOk(reviewsJson([null]));
    expect((await fetchHumanApproval("o", "r", 1, head, nullNode)).error).toContain("malformed review");
    const noPageInfo: GhRunner = async () =>
      ghOk(JSON.stringify({ data: { repository: { pullRequest: { author: { login: "a" }, latestOpinionatedReviews: { nodes: [] } } } } }));
    expect((await fetchHumanApproval("o", "r", 1, head, noPageInfo)).error).toContain("page info");
  });
});
