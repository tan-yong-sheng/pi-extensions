import { afterEach, describe, expect, test } from "bun:test";
import {
  configuredBrowserBackend,
  hasOrcaContext,
  selectBrowserBackend,
} from "./backend.ts";

const originalEnvironment = {
  backend: process.env.WEB_BROWSER_TOOL_BACKEND,
  worktree: process.env.ORCA_WORKTREE_ID,
  workspace: process.env.ORCA_WORKSPACE_ID,
};

afterEach(() => {
  if (originalEnvironment.backend === undefined) delete process.env.WEB_BROWSER_TOOL_BACKEND;
  else process.env.WEB_BROWSER_TOOL_BACKEND = originalEnvironment.backend;
  if (originalEnvironment.worktree === undefined) delete process.env.ORCA_WORKTREE_ID;
  else process.env.ORCA_WORKTREE_ID = originalEnvironment.worktree;
  if (originalEnvironment.workspace === undefined) delete process.env.ORCA_WORKSPACE_ID;
  else process.env.ORCA_WORKSPACE_ID = originalEnvironment.workspace;
});

describe("browser backend selection", () => {
  test("defaults to automatic selection", () => {
    delete process.env.WEB_BROWSER_TOOL_BACKEND;
    expect(configuredBrowserBackend()).toBe("auto");
  });

  test("automatically falls back to agent-browser outside Orca", async () => {
    delete process.env.WEB_BROWSER_TOOL_BACKEND;
    delete process.env.ORCA_WORKTREE_ID;
    delete process.env.ORCA_WORKSPACE_ID;

    expect(hasOrcaContext()).toBe(false);
    expect((await selectBrowserBackend(process.cwd())).name).toBe("agent-browser");
  });

  test("preserves explicit backend overrides", async () => {
    process.env.WEB_BROWSER_TOOL_BACKEND = "agent-browser";
    expect((await selectBrowserBackend(process.cwd())).name).toBe("agent-browser");

    process.env.WEB_BROWSER_TOOL_BACKEND = "orca";
    expect((await selectBrowserBackend(process.cwd())).name).toBe("orca");
  });
});
