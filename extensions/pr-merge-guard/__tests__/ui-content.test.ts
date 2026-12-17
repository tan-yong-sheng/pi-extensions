import { describe, expect, it } from "bun:test";
import { checkUiSurfaceApproval } from "../index.ts";
import type { GhResult, GhRunner } from "../index.ts";
import { blobJson, isPrMetadataCall } from "./helpers.ts";

// The UI-surface policy has two stages: path rules, then a content read for
// executable source. These tests drive checkUiSurfaceApproval end to end so
// the content stage cannot silently stop being consulted.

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

function reviewsJson(reviews: unknown[], author = "someone"): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          author: { login: author },
          latestOpinionatedReviews: { nodes: reviews, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    },
  });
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

function withMeta(count: number, inner: GhRunner): GhRunner {
  return async (args, env) => {
    if (isPrMetadataCall(args)) return ghOk(JSON.stringify({ changed_files: count }));
    return inner(args, env);
  };
}

function withMetaBase(count: number, base: string, inner: GhRunner): GhRunner {
  return async (args, env) => {
    if (isPrMetadataCall(args)) {
      return ghOk(JSON.stringify({ changed_files: count, base: { sha: base } }));
    }
    return inner(args, env);
  };
}

describe("checkUiSurfaceApproval", () => {
  const head = "head1";

  /** A PR whose only change is already a UI path: no content read is needed. */
  const FILES_UI_ONLY = JSON.stringify([[{ filename: "extensions/task-orchestrator/ui/message-section.ts" }]]);

  /**
   * Answer the three reads the check makes: the changed-file list, the
   * batched blob-content query, and the reviewer query. Executable source
   * gets plain text by default, so only the path rules decide.
   */
  function surfaceRunner(files: string, reviews: string, blobText = "export const x = 1;\n"): GhRunner {
    return async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(files);
      if (joined.includes("object(expression:")) return ghOk(blobJson(blobText));
      return ghOk(reviews);
    };
  }

  it("allows a PR that touches no UI surface", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMeta(1, surfaceRunner(FILES_NO_UI, reviewsJson([]))),
    );
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
  });

  it("refuses a UI PR without a human approval", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMeta(2, surfaceRunner(FILES_UI, reviewsJson([]))),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.lookupError).toBeUndefined();
    expect(result.reason).toContain("human approval");
  });

  it("allows a UI PR with a collaborator approval on the head", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMeta(2, surfaceRunner(FILES_UI, reviewsJson([review()]))),
    );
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
        ? ghOk(FILES_UI_ONLY)
        : { ok: false, code: 1, stdout: "", stderr: "denied" };
    const failed = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(1, failing));
    expect(failed.allow).toBe(false);
    expect(failed.lookupError).toBe(true);
    expect(failed.reason).toContain("human approval");

    const notJson: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI_ONLY) : ghOk("not json");
    const broken = await checkUiSurfaceApproval("o", "r", 1, head, withMeta(1, notJson));
    expect(broken.allow).toBe(false);
    expect(broken.lookupError).toBe(true);
  });

  it("reports the UI paths it found", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMeta(1, surfaceRunner(FILES_UI_ONLY, reviewsJson([]))),
    );
    expect(result.uiSurface).toBe(true);
    expect(result.paths).toEqual(["extensions/task-orchestrator/ui/message-section.ts"]);
  });

  it("classifies executable source by content: a renderer marker is a surface", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(FILES_NO_UI, reviewsJson([]), 'import { Text } from "@earendil-works/pi-tui";\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.paths).toEqual(["extensions/task-orchestrator/peer/service.ts"]);
    expect(result.reason).toContain("human approval");
  });

  it("classifies executable source by content: a ui widget call is a surface", async () => {
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(FILES_NO_UI, reviewsJson([]), "ctx.ui.setWidget(() => null);\n")),
    );
    expect(result.allow).toBe(false);
    expect(result.paths).toEqual(["extensions/task-orchestrator/peer/service.ts"]);
  });

  it("gates a repository TUI renderer that lives outside a UI directory", async () => {
    // extensions/queue-steer/editor-host.ts renders the inline editor and
    // imports the TUI library, but its path has no UI directory segment.
    const renderer = JSON.stringify([[{ filename: "extensions/queue-steer/editor-host.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'import { matchesKey } from "@earendil-works/pi-tui";\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.paths).toEqual(["extensions/queue-steer/editor-host.ts"]);
  });

  it("gates a renderer reached through an aliased UI context", async () => {
    // extensions/scheduler.ts calls statusUi.setWidget(...) where statusUi
    // is an aliased UI context, not ctx.ui.
    const renderer = JSON.stringify([[{ filename: "extensions/scheduler.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'statusUi.setWidget(DOCK_KEY, undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.paths).toEqual(["extensions/scheduler.ts"]);
  });

  it("gates a renderer reached through a destructured UI context", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'const { ui } = ctx;\nui.setWidget("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("gates a renderer reached through a method pulled out of the UI context", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'const { setWidget } = ctx.ui;\nsetWidget("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("gates a renderer reached through bracket member access", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'ctx.ui["setWidget"]("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("gates a renderer called through optional call syntax", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'ctx.ui.setWidget?.("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("gates a renderer reached through an aliased method reference", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'const draw = ctx.ui.setWidget;\ndraw("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("gates a renderer reached through an unqualified method alias", async () => {
    const renderer = JSON.stringify([[{ filename: "extensions/lib/helper.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'const { setWidget } = ctx.ui;\nconst draw = setWidget;\ndraw("k", undefined);\n')),
    );
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
  });

  it("does not treat a declared UI method as a renderer", async () => {
    // A mock that declares the method renders nothing.
    const renderer = JSON.stringify([[{ filename: "extensions/lib/mock.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head,
      withMeta(1, surfaceRunner(renderer, reviewsJson([]), 'setWidget(key: string, factory: unknown) {\n\treturn key;\n}\n')),
    );
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
  });

  it("treats an unreadable executable source as a surface", async () => {
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(FILES_NO_UI);
      if (joined.includes("object(expression:")) return ghOk(blobJson(null));
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("extensions/task-orchestrator/peer/service.ts");
  });

  it("treats a PR with too many executable files as a surface without reading them", async () => {
    const many = JSON.stringify(
      [Array.from({ length: 201 }, (_, i) => ({ filename: `lib/file-${i}.ts` }))],
    );
    let reads = 0;
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(many);
      if (joined.includes("object(expression:")) {
        reads += 1;
        return ghOk(blobJson("export const x = 1;\n"));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(201, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(reads).toBe(0);
  });

  it("keeps the deletion retry inside the advertised read bound", async () => {
    // Every deleted file costs a head read and a base retry, so a PR whose
    // deletions would push the check past the bound is treated as a surface
    // without the retry.
    const deleted = JSON.stringify([
      Array.from({ length: 150 }, (_, i) => ({ filename: `lib/del-${i}.ts`, status: "removed" })),
    ]);
    let reads = 0;
    let baseReads = 0;
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(deleted);
      if (joined.includes("object(expression:")) {
        // Count the blobs, not the calls: the reads are batched.
        reads += (joined.match(/object\(expression:/g) ?? []).length;
        if (joined.includes("base1:")) baseReads += (joined.match(/object\(expression:/g) ?? []).length;
        return ghOk(blobJson(null));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(150, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    // The head reads happened; the base retries did not, because the
    // retries would have taken the check past its bound.
    expect(reads).toBe(150);
    expect(baseReads).toBe(0);
  });

  it("marks a failed content read as a lookup error, not a missing approval", async () => {
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(FILES_NO_UI);
      if (joined.includes("object(expression:")) {
        return { ok: false, code: 1, stdout: "", stderr: "read denied" };
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.lookupError).toBe(true);
    expect(result.reason).toContain("could not read the changed file contents");
  });

  it("marks a malformed content response as a lookup error", async () => {
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(FILES_NO_UI);
      if (joined.includes("object(expression:")) return ghOk("not json");
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.lookupError).toBe(true);
  });

  it("reads a deletion at the base and finds the renderer marker", async () => {
    const deleted = JSON.stringify([[{ filename: "lib/deleted.ts", status: "removed" }]]);
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(deleted);
      if (joined.includes("object(expression:")) {
        // The head read finds nothing (the file is gone); the base read has it.
        return ghOk(joined.includes('"head1:lib/deleted.ts"') ? blobJson(null) : blobJson("ctx.ui.setWidget(() => null);\n"));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("lib/deleted.ts");
  });

  it("classifies the previous side of a rename", async () => {
    const renamed = JSON.stringify([
      [{ filename: "lib/plain.ts", previous_filename: "extensions/task-orchestrator/ui/message-section.ts" }],
    ]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMeta(1, surfaceRunner(renamed, reviewsJson([]))),
    );
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("extensions/task-orchestrator/ui/message-section.ts");
  });

  it("classifies the previous side of a rename by content at the base", async () => {
    const renamed = JSON.stringify([[{ filename: "README.md", previous_filename: "lib/renderer.ts" }]]);
    const seen: string[] = [];
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(renamed);
      if (joined.includes("object(expression:")) {
        // The renderer marker exists only at the base, so the old path has to
        // be read at the base commit to be classified.
        if (joined.includes('"base1:lib/renderer.ts"')) {
          seen.push("base1:lib/renderer.ts");
          return ghOk(blobJson("ctx.ui.setStatus(\"x\");\n"));
        }
        seen.push("head");
        return ghOk(blobJson("export const plain = 1;\n"));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("lib/renderer.ts");
    expect(seen).toContain("base1:lib/renderer.ts");
  });

  it("allows a rename whose previous side has no renderer marker", async () => {
    const renamed = JSON.stringify([[{ filename: "README.md", previous_filename: "lib/plain.ts" }]]);
    const result = await checkUiSurfaceApproval(
      "o", "r", 1, head, withMetaBase(1, "base1", surfaceRunner(renamed, reviewsJson([]))),
    );
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
  });

  it("classifies a modified file by its base content too", async () => {
    // The head has no renderer marker, but the base had one: the change
    // removes a rendered surface, so it still needs a human. Both sides are
    // read in one batched query, head alias f0 and base alias f1.
    const modified = JSON.stringify([[{ filename: "lib/renderer.ts", status: "modified" }]]);
    const seen: string[] = [];
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(modified);
      if (joined.includes("object(expression:")) {
        if (joined.includes('"head1:lib/renderer.ts"')) seen.push("head1:lib/renderer.ts");
        if (joined.includes('"base1:lib/renderer.ts"')) seen.push("base1:lib/renderer.ts");
        return ghOk(JSON.stringify({ data: { repository: {
          f0: { text: "export const plain = 1;\n" },
          f1: { text: "ctx.ui.setStatus(\"x\");\n" },
        } } }));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("lib/renderer.ts");
    expect(seen).toContain("base1:lib/renderer.ts");
    expect(seen).toContain("head1:lib/renderer.ts");
  });

  it("classifies a changed-status file by its base content too", async () => {
    const changed = JSON.stringify([[{ filename: "lib/renderer.ts", status: "changed" }]]);
    const seen: string[] = [];
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(changed);
      if (joined.includes("object(expression:")) {
        if (joined.includes('"head1:lib/renderer.ts"')) seen.push("head1:lib/renderer.ts");
        if (joined.includes('"base1:lib/renderer.ts"')) seen.push("base1:lib/renderer.ts");
        return ghOk(JSON.stringify({ data: { repository: {
          f0: { text: "export const plain = 1;\n" },
          f1: { text: "ctx.ui.setStatus(\"x\");\n" },
        } } }));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(false);
    expect(result.paths).toContain("lib/renderer.ts");
    expect(seen).toContain("base1:lib/renderer.ts");
    expect(seen).toContain("head1:lib/renderer.ts");
  });

  it("does not read the base of an added file", async () => {
    // An added file has no base blob: reading one would be a lookup error.
    const added = JSON.stringify([[{ filename: "lib/added.ts", status: "added" }]]);
    const seen: string[] = [];
    const runner: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(added);
      if (joined.includes("object(expression:")) {
        seen.push(joined);
        return ghOk(blobJson("export const plain = 1;\n"));
      }
      return ghOk(reviewsJson([]));
    };
    const result = await checkUiSurfaceApproval("o", "r", 1, head, withMetaBase(1, "base1", runner));
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
    expect(seen.some((entry) => entry.includes("base1:"))).toBe(false);
  });
});
