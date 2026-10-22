// The one fix a unit test cannot prove: when stderr's reader is gone, a warning
// the guard emits must not kill the process. `process.stderr.write` reports
// EPIPE as an async 'error' event that print/json mode has no listener for, so
// this spawns a real child with a destroyed stderr and drives the real guard.
import { spawn } from "node:child_process";
import { describe, expect, it } from "bun:test";

const GUARD_MODULE = new URL("../pr-size-guard.ts", import.meta.url).href;

/** Runs the guard headless in a child whose stderr pipe is already closed. */
function runWithClosedStderr(body: string): Promise<{ code: number | null; stdout: string }> {
  const script = `
    const guard = (await import(${JSON.stringify(GUARD_MODULE)})).default;
    const ok = (stdout = "") => ({ stdout, stderr: "", code: 0, killed: false });
    const handlers = new Map();
    const pi = {
      on(event, handler) { handlers.set(event, handler); return () => {}; },
      exec(name, args) {
        const j = args.join(" ");
        if (j.startsWith("symbolic-ref --quiet --short HEAD")) return Promise.resolve(ok("feature/x\\n"));
        if (j.startsWith("rev-parse --verify origin/main")) return Promise.resolve(ok("sha\\n"));
        if (j.startsWith("merge-base")) return Promise.resolve(ok("abc\\n"));
        if (j.includes("--numstat")) return Promise.resolve(ok("500\\t400\\tf.ts\\n"));
        if (j.includes("--name-only")) return Promise.resolve(ok("f.ts\\0"));
        if (j.startsWith("rev-parse --short HEAD")) return Promise.resolve(ok("deadbee\\n"));
        return Promise.resolve(ok(""));
      },
    };
    // hasUI: false routes warnings to stderr — the surface whose pipe is closed.
    const ctx = { cwd: "/repo", hasUI: false, signal: undefined, ui: { notify() {} } };
    guard(pi, { resolveGh: () => "/bin/true" });
    ${body}
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", `(async()=>{${script}})()`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.destroy();
    child.on("close", (code) => resolve({ code, stdout: out }));
  });
}

describe("warning delivery into a closed stderr pipe", () => {
  it("completes an oversized-push check without killing the process", async () => {
    const { code, stdout } = await runWithClosedStderr(`
      await handlers.get("tool_call")({ toolName: "bash", input: { command: "git push" } }, ctx);
      process.stdout.write("SURVIVED\\n");
    `);
    expect(stdout).toContain("SURVIVED");
    expect(code).toBe(0);
  });
});
