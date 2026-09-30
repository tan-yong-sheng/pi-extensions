import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type BrowserSessionInfo = {
  session: string;
  source: "explicit" | "agent-id" | "process" | "worktree";
  agentId?: string;
  workspace?: string;
  profile?: string;
};

type BrowserSessionInput = {
  explicitSession?: unknown;
  agentId?: unknown;
  workspace?: unknown;
  profile?: unknown;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function worktreeIdentity(workspace: string | undefined): string {
  if (!workspace) return "";
  const cwd = resolve(workspace);
  try {
    const result = spawnSync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const root = typeof result.stdout === "string" ? result.stdout.trim() : "";
    if (result.status === 0 && root) return realpathSync(root);
  } catch {
    // Fall back to the caller's workspace when Git is unavailable.
  }
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function hashSession(parts: string[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 20);
  return `web-browser-${digest}`;
}

/**
 * Derive an isolated agent-browser session without writing local state.
 *
 * A caller-provided session always wins. Otherwise the default is stable per
 * worktree and profile so agents working in one worktree share one logical
 * browser session. Explicit sessions remain the escape hatch for isolation.
 */
export function deriveBrowserSession(
  input: BrowserSessionInput = {},
): BrowserSessionInfo {
  const explicitSession = text(input.explicitSession);
  if (explicitSession) {
    return { session: explicitSession, source: "explicit" };
  }

  const agentId = text(input.agentId);
  const workspace = text(input.workspace);
  const profile = text(input.profile) ?? "default";
  const session = hashSession([
    "v3",
    "worktree",
    worktreeIdentity(workspace),
    profile,
  ]);

  return {
    session,
    source: "worktree",
    agentId,
    workspace,
    profile,
  };
}
