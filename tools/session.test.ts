import { describe, expect, test } from "bun:test";
import { deriveBrowserSession } from "./session.ts";

describe("browser session derivation", () => {
  test("derives one stable logical session per workspace and profile", () => {
    const first = deriveBrowserSession({ workspace: "/worktrees/project" });
    const second = deriveBrowserSession({ workspace: "/worktrees/project" });
    expect(first).toEqual(second);
    expect(first.source).toBe("worktree");
  });

  test("keeps profiles isolated within a worktree", () => {
    const defaultProfile = deriveBrowserSession({ workspace: "/worktrees/project" });
    const alternateProfile = deriveBrowserSession({
      workspace: "/worktrees/project",
      profile: "alternate",
    });
    expect(alternateProfile.session).not.toBe(defaultProfile.session);
  });

  test("preserves explicit sessions as the escape hatch", () => {
    expect(
      deriveBrowserSession({
        explicitSession: "isolated-flow",
        workspace: "/worktrees/project",
      }),
    ).toEqual({ session: "isolated-flow", source: "explicit" });
  });
});
