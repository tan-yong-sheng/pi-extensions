import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { currentGitBranch, isBashToolCall } from "./lib/bash-tool-call.ts";

const protectedBranches = new Set([
  "main",
  "master",
  "release",
  "production",
]);

export default function protectGitBranches(pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;

    const command = event.input.command;
    if (!/(?:^|[;&|]\s*)git\s+commit\b/.test(command)) return;

    // Not a Git repository, detached HEAD, or lookup failure -> null.
    const branch = await currentGitBranch(pi, ctx);
    if (branch === null) return;
    if (!protectedBranches.has(branch)) return;

    return {
      block: true,
      reason: `Committing directly to protected branch "${branch}" is not allowed.`,
    };
  });
}
