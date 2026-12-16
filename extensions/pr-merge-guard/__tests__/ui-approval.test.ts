import { describe, expect, it } from "bun:test";
import {
  checkUiSurfaceApproval,
  fetchHumanApproval,
  hasUiSurface,
  isUiSurfacePath,
  uiSurfacePaths,
} from "../index.ts";
import type { GhResult, GhRunner } from "../index.ts";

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
    data: { repository: { pullRequest: { author: { login: author }, reviews: { nodes: reviews } } } },
  });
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
    expect(isUiSurfacePath(".agents/skills/weekly-review/loop-prompt.md")).toBe(false);
  });

  it("treats a shipped html page as a surface but a spec document as not", () => {
    expect(isUiSurfacePath("extensions/task-orchestrator/ui/page.html")).toBe(true);
    expect(isUiSurfacePath("site/index.html")).toBe(true);
    expect(isUiSurfacePath("extensions/task-orchestrator/docs/specs/subagent-control-channel-visual.html")).toBe(false);
    expect(isUiSurfacePath("docs/adr/ADR-0018-queue.md")).toBe(false);
  });

  it("lists only the surface paths", () => {
    expect(uiSurfacePaths(["a/ui/x.ts", "b/y.ts"])).toEqual(["a/ui/x.ts"]);
    expect(hasUiSurface(["a/ui/x.ts", "b/y.ts"])).toBe(true);
    expect(hasUiSurface(["b/y.ts"])).toBe(false);
  });
});

describe("fetchHumanApproval", () => {
  const head = "head1";

  it("accepts an approval by a collaborator on the same head", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          { state: "APPROVED", commit: { oid: head }, author: { login: "owner" }, authorAssociation: "OWNER" },
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(true);
    expect(result.approver).toBe("owner");
  });

  it("rejects an approval by a non-collaborator", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          { state: "APPROVED", commit: { oid: head }, author: { login: "bot" }, authorAssociation: "NONE" },
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
  });

  it("rejects an approval on older code", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson([
          { state: "APPROVED", commit: { oid: "old" }, author: { login: "owner" }, authorAssociation: "OWNER" },
        ]),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
  });

  it("rejects an author approving their own change", async () => {
    const runner: GhRunner = async () =>
      ghOk(
        reviewsJson(
          [{ state: "APPROVED", commit: { oid: head }, author: { login: "author" }, authorAssociation: "OWNER" }],
          "author",
        ),
      );
    const result = await fetchHumanApproval("o", "r", 1, head, runner);
    expect(result.approved).toBe(false);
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
});

describe("checkUiSurfaceApproval", () => {
  const head = "head1";

  it("allows a PR that touches no UI surface", async () => {
    const runner: GhRunner = async () => ghOk(FILES_NO_UI);
    const result = await checkUiSurfaceApproval("o", "r", 1, head, runner);
    expect(result.allow).toBe(true);
    expect(result.uiSurface).toBe(false);
  });

  it("refuses a UI PR without a human approval", async () => {
    const runner: GhRunner = async (args) =>
      args.join(" ").includes("/files") ? ghOk(FILES_UI) : ghOk(reviewsJson([]));
    const result = await checkUiSurfaceApproval("o", "r", 1, head, runner);
    expect(result.allow).toBe(false);
    expect(result.uiSurface).toBe(true);
    expect(result.reason).toContain("human approval");
  });

  it("allows a UI PR with a collaborator approval on the head", async () => {
    const runner: GhRunner = async (args) =>
      args.join(" ").includes("/files")
        ? ghOk(FILES_UI)
        : ghOk(
            reviewsJson([
              { state: "APPROVED", commit: { oid: head }, author: { login: "owner" }, authorAssociation: "OWNER" },
            ]),
          );
    const result = await checkUiSurfaceApproval("o", "r", 1, head, runner);
    expect(result.allow).toBe(true);
    expect(result.approver).toBe("owner");
  });

  it("refuses when the changed files cannot be read", async () => {
    const runner: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "denied" });
    const result = await checkUiSurfaceApproval("o", "r", 1, head, runner);
    expect(result.allow).toBe(false);
    expect(result.reason).toContain("changed files");
  });
});
