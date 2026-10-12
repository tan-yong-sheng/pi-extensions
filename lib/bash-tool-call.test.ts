import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { currentGitBranch, execGit, isBashToolCall } from "./bash-tool-call.ts";

const ctx = { cwd: "/tmp/some-repo" } as Parameters<typeof currentGitBranch>[1];

/** Records how exec was called, so the call shape can be asserted. */
function fakePi(result: { stdout?: string; stderr?: string; code?: number }) {
  const calls: { command: unknown; args: unknown; options: unknown }[] = [];
  const pi = {
    exec(command: unknown, args?: unknown, options?: unknown) {
      calls.push({ command, args, options });
      return Promise.resolve({
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        code: result.code ?? 0,
        killed: false,
      });
    },
  } as unknown as ExtensionAPI;
  return { pi, calls };
}

describe("isBashToolCall", () => {
  it("narrows a bash tool call", () => {
    const event = { toolName: "bash", input: { command: "ls" } } as unknown as ToolCallEvent;
    expect(isBashToolCall(event)).toBe(true);
  });

  it("rejects a non-bash tool call", () => {
    const event = { toolName: "read", input: { path: "x" } } as unknown as ToolCallEvent;
    expect(isBashToolCall(event)).toBe(false);
  });
});

describe("execGit call shape", () => {
  // This is the regression that silently disabled git-trunk-commit-guard: the command
  // was passed as one string with the options object in the args position, and
  // the result field was read as `exitCode`. Neither exists on the SDK.
  // If the SDK ever changes this signature again, fail here, loudly.
  it("passes command, args array, and cwd in options", async () => {
    const { pi, calls } = fakePi({ stdout: "main\n", code: 0 });
    await execGit(pi, ctx, ["symbolic-ref", "--quiet", "--short", "HEAD"]);

    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("git");
    expect(Array.isArray(calls[0].args)).toBe(true);
    expect(calls[0].args).toEqual(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    expect(calls[0].options).toEqual({ cwd: "/tmp/some-repo" });
  });

  it("never folds the subcommand into the command string", async () => {
    const { pi, calls } = fakePi({ stdout: "main\n" });
    await execGit(pi, ctx, ["status"]);
    expect(String(calls[0].command)).not.toContain("status");
  });
});

describe("currentGitBranch", () => {
  it("returns the trimmed branch on success", async () => {
    const { pi } = fakePi({ stdout: "feature/x\n", code: 0 });
    expect(await currentGitBranch(pi, ctx)).toBe("feature/x");
  });

  it("returns null when git fails (not a repo, detached HEAD)", async () => {
    const { pi } = fakePi({ stdout: "", stderr: "fatal: not a git repository", code: 128 });
    expect(await currentGitBranch(pi, ctx)).toBeNull();
  });

  it("returns null on empty stdout", async () => {
    const { pi } = fakePi({ stdout: "   \n", code: 0 });
    expect(await currentGitBranch(pi, ctx)).toBeNull();
  });

  it("returns null when the result carries a non-zero exit code", async () => {
    // The specific shape of the original bug: reading a field that does not
    // exist yields undefined, and `undefined !== 0` made the guard bail early
    // on every single call.
    const { pi } = fakePi({ code: 1 });
    expect(await currentGitBranch(pi, ctx)).toBeNull();
  });
});
