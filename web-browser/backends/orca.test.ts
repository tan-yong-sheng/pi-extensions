import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { BrowserCommand } from "../core/protocol.ts";
import { TOOL_DEFINITIONS } from "../tools/catalog.ts";
import {
  buildOrcaArgs,
  orcaCapabilities,
  parseOrcaResponse,
  resolveOrcaTarget,
  orcaBrowserBackend,
  runOrca,
  unsupportedOrcaTool,
} from "./orca.ts";

describe("Orca browser adapter", () => {
  test("resolves an explicit Orca worktree marker without using the Pi session hash", () => {
    expect(
      resolveOrcaTarget("/worktrees/project", {
        ORCA_WORKTREE_ID: "wt-123",
      }),
    ).toEqual({ worktree: "id:wt-123" });
  });

  test("falls back to the current workspace path and preserves an approved page", () => {
    expect(
      resolveOrcaTarget("/worktrees/project", {
        WEB_BROWSER_TOOL_ORCA_PAGE: "page-7",
        WEB_BROWSER_TOOL_ORCA_PROFILE: "profile-a",
      }),
    ).toEqual({
      worktree: "path:/worktrees/project",
      page: "page-7",
      profile: "profile-a",
    });
  });

  test("builds page-scoped interaction commands with JSON output", () => {
    expect(
      buildOrcaArgs("click", { selector: "@e3" }, {
        worktree: "id:wt-123",
        page: "page-7",
      }),
    ).toEqual([
      "click",
      "--element",
      "@e3",
      "--worktree",
      "id:wt-123",
      "--page",
      "page-7",
      "--json",
    ]);
    expect(
      buildOrcaArgs("fill", { selector: "@e1", text: "hello" }, {
        worktree: "id:wt-123",
      }),
    ).toEqual([
      "fill",
      "--element",
      "@e1",
      "--value",
      "hello",
      "--worktree",
      "id:wt-123",
      "--json",
    ]);
  });

  test("maps navigation, wait, and screenshot variants", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(buildOrcaArgs("open", { url: "https://example.com" }, target)).toEqual([
      "goto",
      "--url",
      "https://example.com",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("wait", { text: "Ready", timeout: 3000 }, target)).toEqual([
      "wait",
      "--text",
      "Ready",
      "--timeout",
      "3000",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("screenshot", { full: true, screenshotFormat: "jpeg" }, target)).toEqual([
      "full-screenshot",
      "--format",
      "jpeg",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
  });

  test("maps Orca-supported get and scroll operations", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(buildOrcaArgs("scroll", { amount: 500 }, target)).toEqual([
      "scroll",
      "--direction",
      "down",
      "--amount",
      "500",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("get", { what: "count", selector: "button" }, target)).toEqual([
      "get",
      "--what",
      "count",
      "--element",
      "button",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("get", { what: "box", selector: "#main" }, target)).toEqual([
      "get",
      "--what",
      "box",
      "--element",
      "#main",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("get", { what: "cdp-url" }, target)).toEqual([
      "get",
      "--what",
      "cdp-url",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
  });

  test("maps eval to an expression evaluation", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(
      buildOrcaArgs("eval", { expression: "document.title" }, target),
    ).toEqual([
      "eval",
      "--expression",
      "document.title",
      "--worktree",
      "path:/worktrees/project",
      "--page",
      "page-1",
      "--json",
    ]);
  });

  test("rejects Orca-incompatible options instead of dropping them", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const requests: BrowserCommand[] = [
      { tool: "snapshot", args: { selector: "#main" } },
      { tool: "wait", args: { download: true } },
      { tool: "wait", args: { selector: "#spinner", state: "detached" } },
      { tool: "doctor", args: { webgpu: true } },
      { tool: "scroll", args: { selector: ".panel" } },
      { tool: "get", args: { what: "text" } },
      { tool: "open", args: { url: "about:blank", headed: false } },
      { tool: "screenshot", args: { selector: "#main" } },
      { tool: "snapshot", args: { depth: 2 } },
      { tool: "open", args: { url: "about:blank", allowedDomains: ["example.com"] } },
    ];
    for (const request of requests) {
      const result = await orcaBrowserBackend.execute(request, context);
      expect(result.errorCode).toBe("unsupported");
      expect(result.backend).toBe("orca");
    }
  });

  test("normalizes Orca JSON success and error envelopes", () => {
    expect(parseOrcaResponse('{"ok":true,"result":{"text":"Ready"}}')).toMatchObject({
      ok: true,
      output: '{"text":"Ready"}',
    });
    expect(parseOrcaResponse('{"ok":false,"error":{"code":"NO_RUNTIME","message":"offline"}}')).toMatchObject({
      ok: false,
      error: "offline",
      errorCode: "NO_RUNTIME",
    });
  });

  test("maps hover, dblclick, check, uncheck, select, upload, and download to Orca arguments", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(buildOrcaArgs("hover", { selector: "@e3" }, target)).toEqual([
      "hover", "--element", "@e3",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("dblclick", { selector: "#row-1" }, target)).toEqual([
      "dblclick", "--element", "#row-1",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("check", { selector: "#terms" }, target)).toEqual([
      "check", "--element", "#terms",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("uncheck", { selector: "#promo" }, target)).toEqual([
      "uncheck", "--element", "#promo",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(buildOrcaArgs("select", { selector: "#country", values: ["US"] }, target)).toEqual([
      "select", "--element", "#country", "--value", "US",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(
      buildOrcaArgs("upload", { selector: "#file-input", files: ["./doc.pdf", "./image.png"] }, target),
    ).toEqual([
      "upload", "--element", "#file-input", "--files", "./doc.pdf,./image.png",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
    expect(
      buildOrcaArgs("download", { selector: "#download-btn", path: "./report.pdf" }, target),
    ).toEqual([
      "download", "--selector", "#download-btn", "--path", "./report.pdf",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
  });

  test("rejects Orca select without values and with multiple values", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    for (const args of [{ selector: "#country" }, { selector: "#country", values: [] }, { selector: "#country", values: ["US", "CA"] }]) {
      const result = await orcaBrowserBackend.execute(
        { tool: "select", args },
        context,
      );
      expect(result.errorCode).toBe("unsupported");
    }
  });

  test("rejects Orca upload without files and download without path", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const uploadResult = await orcaBrowserBackend.execute(
      { tool: "upload", args: { selector: "#file-input", files: [] } },
      context,
    );
    expect(uploadResult.errorCode).toBe("unsupported");

    const downloadResult = await orcaBrowserBackend.execute(
      { tool: "download", args: { selector: "#download-btn" } },
      context,
    );
    expect(downloadResult.errorCode).toBe("unsupported");
  });

  test("reports unsupported semantics instead of silently dropping them", () => {
    expect(unsupportedOrcaTool("state", "atomic browser state save/load")).toMatchObject({
      code: 1,
      errorCode: "unsupported",
      errorDetails: {
        capability: "atomic browser state save/load",
        backend: "orca",
      },
    });
  });

  test("keeps type failures structured when no owned tab exists", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "type", args: { selector: "#name", text: "Alice", clear: true, session: "missing" } },
      { cwd: "/worktrees/project", sessionId: "test-session" },
    );
    expect(result).toMatchObject({ code: 1, errorCode: "unsupported", backend: "orca" });
  });

  test("type clear=true without owned tab returns structured unsupported", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "type", args: { selector: "#name", text: "Alice", clear: true, session: "no-tab" } },
      { cwd: "/worktrees/project", sessionId: "test-session" },
    );
    expect(result.errorCode).toBe("unsupported");
    expect(result.backend).toBe("orca");
    expect(result.code).toBe(1);
    expect(result.error).toContain("owned browser tab");
  });

  test("type append (clear=false) without owned tab returns structured unsupported", async () => {
    const result = await orcaBrowserBackend.execute(
      { tool: "type", args: { selector: "#name", text: " Alice", clear: false, session: "no-tab" } },
      { cwd: "/worktrees/project", sessionId: "test-session" },
    );
    expect(result.errorCode).toBe("unsupported");
    expect(result.backend).toBe("orca");
    expect(result.code).toBe(1);
  });

  test("top-level isError flags all unsupported Orca paths", async () => {
    const cases: Array<{ tool: string; args: Record<string, unknown> }> = [
      { tool: "read", args: { url: "https://example.com" } },
      { tool: "get", args: { what: "text" } },
      { tool: "state", args: { operation: "list" } },
      { tool: "snapshot", args: { selector: "#main" } },
      { tool: "snapshot", args: { depth: 5 } },
      { tool: "open", args: { url: "about:blank", headed: false } },
      { tool: "scroll", args: { direction: "left" } },
      { tool: "wait", args: { download: true } },
      { tool: "screenshot", args: { selector: "#main" } },
    ];
    for (const c of cases) {
      const result = await orcaBrowserBackend.execute(
        { tool: c.tool as any, args: c.args },
        { cwd: "/worktrees/project", sessionId: "test-session" },
      );
      const failed = result.error !== undefined || result.code !== 0;
      expect(failed).toBe(true);
    }
  });

  test("keeps Orca process and screenshot failures structured", async () => {
    const root = await mkdtemp(join(tmpdir(), "web-browser-orca-test-"));
    const fakeOrca = join(root, "orca-fake.sh");
    const originalBinary = process.env.WEB_BROWSER_TOOL_ORCA_BIN;
    const originalCase = process.env.ORCA_FAKE_CASE;
    await writeFile(fakeOrca, `#!/bin/sh
case "$ORCA_FAKE_CASE" in
  empty) exit 0 ;;
  large) head -c 200001 /dev/zero | tr '\\0' x ;;
  invalid) printf '%s' '{"ok":true,"result":{"image":"'; head -c 1001 /dev/zero | tr '\\0' '!'; printf '%s\\n' '"}}' ;;
  valid) printf '%s\\n' '{"ok":true,"result":{"image":"data:image/png;base64,iVBORw0KGgo="}}' ;;
  *) printf '%s\\n' '{"ok":true,"result":{"status":"ok"}}' ;;
esac
`);
    await chmod(fakeOrca, 0o755);
    try {
      process.env.WEB_BROWSER_TOOL_ORCA_BIN = fakeOrca;
      process.env.ORCA_FAKE_CASE = "empty";
      const empty = await orcaBrowserBackend.execute(
        { tool: "doctor", args: {} },
        { cwd: root },
      );
      expect(empty).toMatchObject({ code: 1, errorCode: "empty_output" });
      expect(empty.error).toContain("no output");

      process.env.ORCA_FAKE_CASE = "large";
      const large = await runOrca(["large"], root, undefined);
      expect(large).toMatchObject({ errorCode: "output_limit" });

      process.env.ORCA_FAKE_CASE = "invalid";
      const invalid = await orcaBrowserBackend.execute(
        { tool: "screenshot", args: { path: join(root, "invalid.png") } },
        { cwd: root },
      );
      expect(invalid).toMatchObject({ code: 1, errorCode: "result_normalization" });

      process.env.ORCA_FAKE_CASE = "valid";
      const writeFailure = await orcaBrowserBackend.execute(
        { tool: "screenshot", args: { path: root } },
        { cwd: root },
      );
      expect(writeFailure).toMatchObject({ code: 1, errorCode: "io_error" });
    } finally {
      if (originalBinary === undefined) delete process.env.WEB_BROWSER_TOOL_ORCA_BIN;
      else process.env.WEB_BROWSER_TOOL_ORCA_BIN = originalBinary;
      if (originalCase === undefined) delete process.env.ORCA_FAKE_CASE;
      else process.env.ORCA_FAKE_CASE = originalCase;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects upload paths containing a comma for Orca", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const result = await orcaBrowserBackend.execute(
      { tool: "upload", args: { selector: "#file", files: ["./doc,comma.pdf"] } },
      context,
    );
    expect(result.errorCode).toBe("invalid_path");
    expect(result.error).toContain("comma");
    expect(result.errorDetails).toMatchObject({
      backend: "orca",
      path: "./doc,comma.pdf",
      reason: "comma_in_path",
    });
  });

  test("rejects upload paths escaping the session working directory", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const result = await orcaBrowserBackend.execute(
      { tool: "upload", args: { selector: "#file", files: ["../../etc/passwd"] } },
      context,
    );
    expect(result.errorCode).toBe("path_traversal");
    expect(result.error).toContain("escape");
  });

  test("rejects upload absolute paths outside the session working directory", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const result = await orcaBrowserBackend.execute(
      { tool: "upload", args: { selector: "#file", files: ["/etc/passwd"] } },
      context,
    );
    expect(result.errorCode).toBe("unsafe_absolute_path");
  });

  test("rejects download paths escaping the session working directory", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const result = await orcaBrowserBackend.execute(
      { tool: "download", args: { selector: "#link", path: "../../../tmp/evil" } },
      context,
    );
    expect(result.errorCode).toBe("path_traversal");
  });

  test("rejects download absolute paths outside the session working directory", async () => {
    const context = { cwd: "/worktrees/project", sessionId: "test-session" };
    const result = await orcaBrowserBackend.execute(
      { tool: "download", args: { selector: "#link", path: "/etc/passwd" } },
      context,
    );
    expect(result.errorCode).toBe("unsafe_absolute_path");
  });

  test("reports partial capabilities for restricted Orca file tools", () => {
    expect(orcaCapabilities.tools.select).toBe("partial");
    expect(orcaCapabilities.tools.upload).toBe("partial");
    expect(orcaCapabilities.tools.download).toBe("partial");
  });

  test("keeps direct Orca builders from silently dropping invalid values", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(buildOrcaArgs("select", { selector: "#country", values: ["US", "CA"] }, target)[0]).toBe("unsupported");
    expect(buildOrcaArgs("upload", { selector: "#file", files: ["./a,b.txt"] }, target)[0]).toBe("unsupported");
  });

  test("select with a single value has full capability coverage", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    expect(buildOrcaArgs("select", { selector: "#country", values: ["US"] }, target)).toEqual([
      "select", "--element", "#country", "--value", "US",
      "--worktree", "path:/worktrees/project",
      "--page", "page-1",
      "--json",
    ]);
  });
});

// ── the no-silent-drop invariant ──────────────────────────────────────────────
//
// Orca's contract is that an option it cannot honour is *reported*, never
// silently dropped. That contract is written down in three places
// (orcaCapabilities, buildOrcaArgs, and the guard chain in execute) and none
// of them owns it, so it held only by coincidence: `type` drops `selector`
// when building argv, and execute patches it back afterwards — but only when
// a session exists, and a session exists only because index.ts injects one for
// session-scoped tools. Three files, none owning the invariant.
//
// The property below is the part that is mechanically checkable: a tool
// advertised `full` must not drop a schema parameter. A drop on a `partial`
// tool is disclosed by the capability itself, so this cannot flag those — and
// it must not, or the fix is a config edit rather than a decision. What it
// does stop is someone promoting a tool to `full` without teaching
// buildOrcaArgs to honour the rest.
//
// Canaries are distinct PER PARAMETER on purpose: a single shared sentinel
// lets one emitted parameter mask another that was dropped.

const NOT_CLI_ARGUMENTS = new Set(["session", "allowedDomains"]);
const canary = (param: string) => `ZZ<${param}>ZZ`;

type DropReport = { tool: string; capability: string; dropped: string[] };

// TOOL_DEFINITIONS types `parameters` as Record<string, unknown> on purpose —
// each tool authors its own JSON Schema inline. Narrow it here rather than
// loosening the shared type for the sake of one test.
type SchemaParams = { properties?: Record<string, unknown>; required?: string[] };

function schemaParams(parameters: Record<string, unknown>): SchemaParams {
  return parameters as SchemaParams;
}

function silentlyDroppedParams(): DropReport[] {
  const target = { worktree: "path:/worktrees/project", page: "page-1" };
  const report: DropReport[] = [];
  for (const tool of Object.keys(orcaCapabilities.tools) as (keyof typeof TOOL_DEFINITIONS)[]) {
    const params = schemaParams(TOOL_DEFINITIONS[tool].parameters);
    const dropped: string[] = [];
    for (const param of Object.keys(params.properties ?? {})) {
      if (NOT_CLI_ARGUMENTS.has(param)) continue;
      const args: Record<string, unknown> = { [param]: canary(param) };
      for (const required of params.required ?? []) {
        if (!(required in args)) args[required] = canary(required);
      }
      let argv: string[];
      try {
        argv = buildOrcaArgs(tool, args, target);
      } catch {
        continue; // throwing is reporting, not dropping.
      }
      const reported = argv[0] === "unsupported";
      const emitted = argv.some((arg) => String(arg).includes(canary(param)));
      if (!reported && !emitted) dropped.push(param);
    }
    if (dropped.length > 0) {
      report.push({ tool, capability: orcaCapabilities.tools[tool] ?? "unknown", dropped });
    }
  }
  return report;
}

describe("Orca capability honesty", () => {
  test("no tool advertised full silently drops a parameter", () => {
    const overclaimed = silentlyDroppedParams().filter((r) => r.capability === "full");
    expect(overclaimed).toEqual([]);
  });

  test("every silent drop is on a known tool, so a new one cannot slip in silently", () => {
    // Snapshot tripwire, deliberately brittle. Adding a parameter to a
    // partial tool's schema without teaching buildOrcaArgs to emit it — or
    // execute to reject it — fails here. The fix is to classify the drop, not
    // to extend this list: that is the whole point.
    expect(
      Object.fromEntries(
        silentlyDroppedParams().map((r) => [r.tool, [...r.dropped].sort()]),
      ),
    ).toEqual({
      open: ["enableReactDevtools", "headed", "headers", "initScript", "restore"],
      snapshot: ["compact", "depth", "interactive", "selector", "urls"],
      click: ["newTab"],
      type: ["clear", "delay", "selector"],
      wait: ["download", "downloadPath", "milliseconds", "state", "timeout"],
      scroll: ["amount", "selector"],
      screenshot: ["annotate", "full", "path", "screenshotDir", "screenshotQuality", "selector"],
      get: ["name"],
      close: ["all"],
      doctor: ["debug", "fix", "headed", "offline", "quick", "webgpu"],
    });
  });

  test("the type selector is dropped by argv construction, so type stays partial", () => {
    // Pins the fragile link. If buildOrcaArgs is ever taught to emit the
    // selector, this assertion fails and the test above starts covering it
    // directly — update it deliberately rather than deleting it.
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    const argv = buildOrcaArgs("type", { selector: "#e1", text: "hi" }, target);
    expect(argv).not.toContain("#e1");
    expect(argv.some((arg) => String(arg).includes("#e1"))).toBe(false);
    // The drop is only safe because the capability discloses it.
    expect(orcaCapabilities.tools.type).toBe("partial");
  });

  test("tools advertised unsupported reject rather than accept-and-ignore", () => {
    const target = { worktree: "path:/worktrees/project", page: "page-1" };
    for (const tool of ["read", "state"] as const) {
      expect(buildOrcaArgs(tool, { url: "https://example.com" }, target)[0]).toBe("unsupported");
    }
  });
});
