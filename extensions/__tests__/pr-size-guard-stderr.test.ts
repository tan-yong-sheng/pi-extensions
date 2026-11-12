// The one fix a unit test cannot prove: when stderr's reader is gone, a warning
// the guard emits must not kill the process. `process.stderr.write` reports
// EPIPE as an async 'error' event that print/json mode has no listener for, so
// this spawns a real child with a destroyed stderr and drives the real guard.
//
// Surviving is only half the contract, though: a sink that silently writes
// nothing also survives. The second case keeps stderr open and asserts the
// message actually arrives — on the surface the guard now uses. The oversized
// warning goes to the LLM, so the child captures `pi.sendMessage` and the test
// asserts the warning is in that capture. Asserting only that stderr stays
// quiet would pass even if the warning were dropped entirely.
import { spawn } from "node:child_process";
import { describe, expect, it } from "bun:test";

const GUARD_MODULE = new URL("../pr-size-guard.ts", import.meta.url).href;

/** Runs the guard headless in a child, optionally with a closed stderr pipe. */
function runHeadless(
  body: string,
  options: { closeStderr: boolean },
): Promise<{ code: number | null; stdout: string; stderr: string; llmMessages: string[] }> {
  const script = `
    const guard = (await import(${JSON.stringify(GUARD_MODULE)})).default;
    const ok = (stdout = "") => ({ stdout, stderr: "", code: 0, killed: false });
    const handlers = new Map();
    const llmMessages = [];
    const pi = {
      on(event, handler) { handlers.set(event, handler); return () => {}; },
      sendMessage(message) { llmMessages.push(message.content); },
    };
    // The process seam, not pi.exec: the guard spawns git/gh through runIn,
    // so the child does not inherit an ambient GIT_DIR (issue #49).
    const run = (name, cwd, args) => {
      const j = args.join(" ");
      if (j.startsWith("symbolic-ref --quiet --short HEAD")) return Promise.resolve(ok("feature/x\\n"));
      if (j.startsWith("rev-parse --verify origin/main")) return Promise.resolve(ok("sha\\n"));
      if (j.startsWith("merge-base")) return Promise.resolve(ok("abc\\n"));
      if (j.includes("--numstat")) return Promise.resolve(ok("500\\t400\\tf.ts\\n"));
      if (j.includes("--name-only")) return Promise.resolve(ok("f.ts\\0"));
      if (j.startsWith("rev-parse --short HEAD")) return Promise.resolve(ok("deadbee\\n"));
      return Promise.resolve(ok(""));
    };
    // hasUI: false routes warnings to stderr — the surface whose pipe is closed.
    const ctx = { cwd: "/repo", hasUI: false, signal: undefined, ui: { notify() {} } };
    guard(pi, { resolveGh: () => "/bin/true", isDirectory: () => true, run });
    ${body}
    process.stdout.write("LLM_MESSAGES:" + JSON.stringify(llmMessages) + "\\n");
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", `(async()=>{${script}})()`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    if (options.closeStderr) child.stderr.destroy();
    child.on("close", (code) => {
      const marker = out.indexOf("LLM_MESSAGES:");
      const llmMessages =
        marker === -1
          ? []
          : (JSON.parse(out.slice(marker + "LLM_MESSAGES:".length).trim()) as string[]);
      resolve({ code, stdout: out, stderr: err, llmMessages });
    });
  });
}

const OVERSIZED_PUSH = `
  await handlers.get("tool_call")({ toolName: "bash", input: { command: "git push" } }, ctx);
  process.stdout.write("COMPLETED\\n");
`;

describe("warning delivery into a closed stderr pipe", () => {
  it("completes an oversized-push check without killing the process", async () => {
    const { code, stdout } = await runHeadless(OVERSIZED_PUSH, { closeStderr: true });
    expect(stdout).toContain("COMPLETED");
    expect(code).toBe(0);
  });
});

describe("warning delivery into an open stderr pipe", () => {
  it("sends oversized warning to LLM without touching stderr", async () => {
    const { code, stdout, stderr, llmMessages } = await runHeadless(OVERSIZED_PUSH, { closeStderr: false });
    expect(stdout).toContain("COMPLETED");
    // The warning reaches the model — the only surface it now uses. Without
    // this assertion the test would pass even if the warning were dropped.
    expect(llmMessages).toHaveLength(1);
    expect(llmMessages[0]).toContain("PR size guard");
    expect(llmMessages[0]).toContain("oversized");
    // Oversized warnings now go to the LLM only — no stderr output.
    expect(stderr).not.toContain("PR size guard");
    expect(code).toBe(0);
  });
});
