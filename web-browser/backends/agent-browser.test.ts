import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  agentBrowserBackend,
  browserEnvironment,
  browserFooterStatus,
  browserFooterText,
  browserStateDirectory,
  buildArgs,
  isNonoSandboxed,
  reconcileBrowserSessions,
  usesFixedCdpMode,
  validateUploadPath,
  validateDownloadPath,
} from "./agent-browser.ts";
import { TOOL_DEFINITIONS } from "../tools/catalog.ts";

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("agent-browser command translation", () => {
  test("formats browser footer status without exposing implementation details", () => {
    expect(browserFooterText(undefined)).toBeUndefined();
    expect(browserFooterText({
      session: "browser-session",
      state: "open",
      mode: "headless",
      current: true,
    })).toBe("web open · headless");
    expect(browserFooterText({
      session: "browser-session",
      state: "shared",
      mode: "headed",
      current: false,
    })).toBe("web shared · headed");
    expect(browserFooterText({
      session: "browser-session",
      state: "unreachable",
      current: true,
    })).toBe("web unreachable");
  });

  test("reports no browser footer status when no ownership record exists", async () => {
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      expect(await browserFooterStatus("missing-browser", "current-owner")).toBeUndefined();
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("reports a live current lease and shared lease from CDP reachability", async () => {
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const ownershipRoot = join(stateRoot, "ownership");
    const browser = `footer-browser-${randomUUID()}`;
    const owner = `footer-owner-${randomUUID()}`;
    const file = join(
      ownershipRoot,
      `${createHash("sha256").update(`${owner}\u0000${browser}`).digest("hex").slice(0, 20)}.json`,
    );
    const profile = join(tmpdir(), "web-browser", `footer-${randomUUID()}`);
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    // Linux nono cannot authorize the kernel's port-0 wildcard bind.
    // Use a reviewed fixed port inside nono while preserving ephemeral allocation elsewhere.
    const testServerPort = process.env.NONO_CAP_FILE ? 19876 : 0;
    const server = Bun.serve({
      port: testServerPort,
      fetch(request) {
        return new URL(request.url).pathname === "/json/version"
          ? Response.json({ Browser: "Chrome/Test" })
          : new Response("not found", { status: 404 });
      },
    });
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      await mkdir(ownershipRoot, { recursive: true });
      await writeFile(file, `${JSON.stringify({
        browserSession: browser,
        ownerSessionId: owner,
        ownerPid: process.pid,
        browserPid: process.pid,
        port: server.port,
        userDataDir: profile,
        mode: "headless",
      })}\n`);

      expect(await browserFooterStatus(browser, owner)).toMatchObject({
        session: browser,
        state: "open",
        mode: "headless",
        current: true,
      });
      expect(await browserFooterStatus(browser, "other-owner")).toMatchObject({
        session: browser,
        state: "shared",
        mode: "headless",
        current: false,
      });
    } finally {
      server.stop();
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("uses platform cache directories for ownership state", () => {
    const home = "/home/test-user";
    expect(browserStateDirectory({}, "linux", home)).toBe(
      "/home/test-user/.cache/web-browser",
    );
    expect(
      browserStateDirectory({ XDG_CACHE_HOME: "/tmp/cache" }, "linux", home),
    ).toBe("/tmp/cache/web-browser");
    expect(browserStateDirectory({}, "darwin", home)).toBe(
      "/home/test-user/Library/Caches/web-browser",
    );
    expect(
      browserStateDirectory({ LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" }, "win32", home),
    ).toBe("C:\\Users\\test\\AppData\\Local/web-browser");
  });

  test("allows an explicit state directory override", () => {
    expect(
      browserStateDirectory({ WEB_BROWSER_TOOL_STATE_DIR: "/tmp/custom-state" }, "linux", "/home/test-user"),
    ).toBe("/tmp/custom-state");
  });

  test("reconciles only stale managed records for the requested Pi session", async () => {
    const root = join(tmpdir(), "web-browser");
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const ownershipRoot = join(stateRoot, "ownership");
    const ownerA = `reconcile-a-${randomUUID()}`;
    const ownerB = `reconcile-b-${randomUUID()}`;
    const browserA = `browser-a-${randomUUID()}`;
    const browserB = `browser-b-${randomUUID()}`;
    const profileA = join(root, `reconcile-test-${randomUUID()}`);
    const profileB = join(root, `reconcile-test-${randomUUID()}`);
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    const fileFor = (owner: string, browser: string) =>
      join(
        ownershipRoot,
        `${createHash("sha256").update(`${owner}\u0000${browser}`).digest("hex").slice(0, 20)}.json`,
      );
    const fileA = fileFor(ownerA, browserA);
    const fileB = fileFor(ownerB, browserB);
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      await mkdir(profileA, { recursive: true });
      await mkdir(profileB, { recursive: true });
      await mkdir(ownershipRoot, { recursive: true });
      await writeFile(fileA, `${JSON.stringify({
        browserSession: browserA,
        ownerSessionId: ownerA,
        ownerPid: 999_999_999,
        userDataDir: profileA,
      })}\n`);
      await writeFile(fileB, `${JSON.stringify({
        browserSession: browserB,
        ownerSessionId: ownerB,
        ownerPid: 999_999_999,
        userDataDir: profileB,
      })}\n`);

      expect(await reconcileBrowserSessions(ownerA)).toEqual([]);
      expect(await pathExists(fileA)).toBe(false);
      expect(await pathExists(fileB)).toBe(true);
      expect(await pathExists(profileA)).toBe(false);
      expect(await pathExists(profileB)).toBe(true);
    } finally {
      await rm(fileA, { force: true });
      await rm(fileB, { force: true });
      await rm(profileA, { recursive: true, force: true });
      await rm(profileB, { recursive: true, force: true });
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("does not auto-close stale daemon-backed records", async () => {
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const ownershipRoot = join(stateRoot, "ownership");
    const owner = `daemon-owner-${randomUUID()}`;
    const browser = `daemon-browser-${randomUUID()}`;
    const file = join(
      ownershipRoot,
      `${createHash("sha256").update(`${owner}\u0000${browser}`).digest("hex").slice(0, 20)}.json`,
    );
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      await mkdir(ownershipRoot, { recursive: true });
      await writeFile(file, `${JSON.stringify({
        browserSession: browser,
        ownerSessionId: owner,
        ownerPid: 999_999_999,
      })}\n`);

      const failures = await reconcileBrowserSessions(owner);
      expect(failures).toEqual([
        `${browser}: stale daemon-backed session requires manual cleanup`,
      ]);
      expect(await pathExists(file)).toBe(true);
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("detects nono from its capability marker and scopes no-sandbox to browser children", () => {
    const original = {
      agentArgs: process.env.AGENT_BROWSER_ARGS,
      capFile: process.env.NONO_CAP_FILE,
      sessionId: process.env.NONO_SESSION_ID,
    };
    try {
      delete process.env.AGENT_BROWSER_ARGS;
      process.env.NONO_CAP_FILE = "/tmp/nono-capability-state.json";
      delete process.env.NONO_SESSION_ID;

      expect(isNonoSandboxed()).toBe(true);
      expect(usesFixedCdpMode()).toBe(true);
      expect(browserEnvironment().AGENT_BROWSER_ARGS).toBe("--no-sandbox");
      expect(process.env.AGENT_BROWSER_ARGS).toBeUndefined();
    } finally {
      if (original.agentArgs === undefined) delete process.env.AGENT_BROWSER_ARGS;
      else process.env.AGENT_BROWSER_ARGS = original.agentArgs;
      if (original.capFile === undefined) delete process.env.NONO_CAP_FILE;
      else process.env.NONO_CAP_FILE = original.capFile;
      if (original.sessionId === undefined) delete process.env.NONO_SESSION_ID;
      else process.env.NONO_SESSION_ID = original.sessionId;
    }
  });

  test("does not add no-sandbox outside nono", () => {
    const original = {
      agentArgs: process.env.AGENT_BROWSER_ARGS,
      capFile: process.env.NONO_CAP_FILE,
      sessionId: process.env.NONO_SESSION_ID,
    };
    try {
      delete process.env.AGENT_BROWSER_ARGS;
      delete process.env.NONO_CAP_FILE;
      delete process.env.NONO_SESSION_ID;

      expect(isNonoSandboxed()).toBe(false);
      expect(browserEnvironment().AGENT_BROWSER_ARGS).toBeUndefined();
    } finally {
      if (original.agentArgs === undefined) delete process.env.AGENT_BROWSER_ARGS;
      else process.env.AGENT_BROWSER_ARGS = original.agentArgs;
      if (original.capFile === undefined) delete process.env.NONO_CAP_FILE;
      else process.env.NONO_CAP_FILE = original.capFile;
      if (original.sessionId === undefined) delete process.env.NONO_SESSION_ID;
      else process.env.NONO_SESSION_ID = original.sessionId;
    }
  });

  test("does not expose the destructive restart parameter", () => {
    expect(TOOL_DEFINITIONS.open.parameters.properties).not.toHaveProperty("restart");
  });

  test("allows open to launch without navigation", () => {
    expect(buildArgs("open", {})).toEqual(["open"]);
  });

  test("returns a non-destructive mode conflict", async () => {
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const ownershipRoot = join(stateRoot, "ownership");
    const owner = `mode-owner-${randomUUID()}`;
    const browser = `mode-browser-${randomUUID()}`;
    const file = join(
      ownershipRoot,
      `${createHash("sha256").update(`${owner}\u0000${browser}`).digest("hex").slice(0, 20)}.json`,
    );
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      await mkdir(ownershipRoot, { recursive: true });
      await writeFile(file, `${JSON.stringify({
        browserSession: browser,
        ownerSessionId: owner,
        ownerPid: 999_999_999,
        mode: "headless",
      })}\n`);

      const result = await agentBrowserBackend.execute(
        { tool: "open", args: { session: browser, headed: true } },
        { cwd: process.cwd(), sessionId: `requester-${randomUUID()}` },
      );
      expect(result.errorCode).toBe("mode_conflict");
      expect(result.errorDetails).toMatchObject({
        current_mode: "headless",
        requested_mode: "headed",
      });
      expect(await pathExists(file)).toBe(true);
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("refuses to close a browser held by another lease", async () => {
    const stateRoot = join(tmpdir(), `web-browser-state-${randomUUID()}`);
    const ownershipRoot = join(stateRoot, "ownership");
    const owner = `lease-owner-${randomUUID()}`;
    const browser = `lease-browser-${randomUUID()}`;
    const file = join(
      ownershipRoot,
      `${createHash("sha256").update(`${owner}\u0000${browser}`).digest("hex").slice(0, 20)}.json`,
    );
    const originalStateDir = process.env.WEB_BROWSER_TOOL_STATE_DIR;
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = stateRoot;
      await mkdir(ownershipRoot, { recursive: true });
      await writeFile(file, `${JSON.stringify({
        browserSession: browser,
        ownerSessionId: owner,
        ownerPid: 999_999_999,
      })}\n`);

      const result = await agentBrowserBackend.execute(
        { tool: "close", args: { session: browser } },
        { cwd: process.cwd(), sessionId: `requester-${randomUUID()}` },
      );
      expect(result.errorCode).toBe("browser_in_use");
      expect(await pathExists(file)).toBe(true);
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
      if (originalStateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = originalStateDir;
    }
  });

  test("builds type with clear and delay options", () => {
    expect(
      buildArgs("type", {
        selector: "@e2",
        text: "additional text",
        clear: true,
        delay: 25,
        session: "session-a",
      }),
    ).toEqual([
      "type",
      "--session",
      "session-a",
      "@e2",
      "--clear",
      "--delay",
      "25",
      "additional text",
    ]);
  });

  test("routes commands to an isolated fixed CDP endpoint when provided", () => {
    expect(buildArgs("snapshot", { session: "agent-a" }, 9555)).toEqual([
      "--cdp",
      "9555",
      "snapshot",
      "--session",
      "agent-a",
      "-i",
    ]);
  });

  test("builds eval with an expression and session", () => {
    expect(
      buildArgs("eval", { expression: "document.title", session: "session-a" }),
    ).toEqual(["eval", "--session", "session-a", "document.title"]);
  });

  test("builds press and navigation commands", () => {
    expect(buildArgs("press", { key: "Control+a", session: "session-a" })).toEqual([
      "press",
      "--session",
      "session-a",
      "Control+a",
    ]);
    expect(buildArgs("back", {})).toEqual(["back"]);
    expect(buildArgs("forward", {})).toEqual(["forward"]);
    expect(buildArgs("reload", {})).toEqual(["reload"]);
  });

  test("builds wait modes without losing the session", () => {
    expect(
      buildArgs("wait", {
        selector: "#spinner",
        state: "hidden",
        session: "session-a",
      }),
    ).toEqual(["wait", "--session", "session-a", "#spinner", "--state", "hidden"]);
    expect(buildArgs("wait", { milliseconds: 1500 })).toEqual(["wait", "1500"]);
    expect(buildArgs("wait", { url: "**/dashboard", timeout: 30_000 })).toEqual([
      "wait",
      "--url",
      "**/dashboard",
      "--timeout",
      "30000",
    ]);
    expect(buildArgs("wait", { load: "networkidle" })).toEqual([
      "wait",
      "--load",
      "networkidle",
    ]);
    expect(buildArgs("wait", { function: "window.appReady === true" })).toEqual([
      "wait",
      "--fn",
      "window.appReady === true",
    ]);
    expect(buildArgs("wait", { text: "Welcome" })).toEqual([
      "wait",
      "--text",
      "Welcome",
    ]);
    expect(buildArgs("wait", { downloadPath: "./report.pdf", timeout: 5_000 })).toEqual([
      "wait",
      "--download",
      "./report.pdf",
      "--timeout",
      "5000",
    ]);
    expect(buildArgs("wait", { download: true })).toEqual(["wait", "--download"]);
  });

  test("builds scroll with direction, amount, and container selector", () => {
    expect(buildArgs("scroll", { amount: 500 })).toEqual(["scroll", "down", "500"]);
    expect(
      buildArgs("scroll", {
        direction: "down",
        amount: 500,
        selector: ".scroll-container",
        session: "session-a",
      }),
    ).toEqual([
      "scroll",
      "--session",
      "session-a",
      "down",
      "500",
      "--selector",
      ".scroll-container",
    ]);
  });

  test("builds read for a URL and agent-friendly output options", () => {
    expect(
      buildArgs("read", {
        url: "https://example.com/article",
        raw: true,
        requireMd: true,
        llms: "index",
        outline: true,
        filter: "overview",
        timeout: 15_000,
        allowedDomains: ["example.com"],
      }),
    ).toEqual([
      "read",
      "--allowed-domains",
      "example.com",
      "https://example.com/article",
      "--raw",
      "--require-md",
      "--llms",
      "index",
      "--outline",
      "--filter",
      "overview",
      "--timeout",
      "15000",
    ]);
    expect(buildArgs("read", {})).toEqual(["read"]);
  });

  test("recovers stale locks and closes persisted leases with close all", async () => {
    const root = await mkdtemp(join(tmpdir(), `web-browser-runner-${randomUUID()}-`));
    const fakeBrowser = join(root, "agent-browser-fake.sh");
    const session = `stale-${randomUUID()}`;
    const owner = `owner-${randomUUID()}`;
    const lock = join(
      root,
      "ownership",
      `${createHash("sha256").update(session).digest("hex").slice(0, 20)}.lock`,
    );
    const persistedSession = `persisted-${randomUUID()}`;
    const persistedFile = join(
      root,
      "ownership",
      `${createHash("sha256").update(`${owner}\u0000${persistedSession}`).digest("hex").slice(0, 20)}.json`,
    );
    const original = {
      stateDir: process.env.WEB_BROWSER_TOOL_STATE_DIR,
      browserBin: process.env.WEB_BROWSER_TOOL_BIN,
      cdpMode: process.env.WEB_BROWSER_TOOL_CDP_MODE,
    };
    await writeFile(fakeBrowser, "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n");
    await chmod(fakeBrowser, 0o755);
    try {
      process.env.WEB_BROWSER_TOOL_STATE_DIR = root;
      process.env.WEB_BROWSER_TOOL_BIN = fakeBrowser;
      // Stale lock recovery only happens on the fixed-CDP path: `open` takes the
      // session lock through ensureManagedBrowser, which is gated on
      // usesFixedCdpMode(). Only the literal "daemon" opts out, so pinning a
      // non-"daemon" mode makes the path below deterministic inside and outside
      // a nono sandbox. NONO_CAP_FILE is deliberately left alone: clearing it
      // changes browser child env and stalls the CDP probe under the sandbox.
      process.env.WEB_BROWSER_TOOL_CDP_MODE = "fixed";
      await mkdir(lock, { recursive: true });
      await writeFile(join(lock, "owner.json"), "{\"pid\":999999999}\n");

      const opened = await agentBrowserBackend.execute(
        { tool: "open", args: { session } },
        { cwd: root, sessionId: owner },
      );
      expect(opened.code).toBe(0);
      expect(await pathExists(lock)).toBe(false);

      await mkdir(join(root, "ownership"), { recursive: true });
      await writeFile(persistedFile, `${JSON.stringify({
        browserSession: persistedSession,
        ownerSessionId: owner,
        ownerPid: process.pid,
        mode: "headless",
      })}\n`);
      const closed = await agentBrowserBackend.execute(
        { tool: "close", args: { all: true } },
        { cwd: root, sessionId: owner },
      );
      expect(closed.code).toBe(0);
      expect(await pathExists(persistedFile)).toBe(false);
    } finally {
      if (original.stateDir === undefined) delete process.env.WEB_BROWSER_TOOL_STATE_DIR;
      else process.env.WEB_BROWSER_TOOL_STATE_DIR = original.stateDir;
      if (original.browserBin === undefined) delete process.env.WEB_BROWSER_TOOL_BIN;
      else process.env.WEB_BROWSER_TOOL_BIN = original.browserBin;
      if (original.cdpMode === undefined) delete process.env.WEB_BROWSER_TOOL_CDP_MODE;
      else process.env.WEB_BROWSER_TOOL_CDP_MODE = original.cdpMode;
      await rm(root, { recursive: true, force: true });
    }
  });

  test("passes the existing CLI gaps through", () => {
    expect(
      buildArgs("open", {
        url: "https://example.com",
        headers: { Authorization: "Bearer token" },
        enableReactDevtools: true,
        initScript: ["./setup.js", "./auth.js"],
      }),
    ).toEqual([
      "open",
      "https://example.com",
      "--headers",
      '{"Authorization":"Bearer token"}',
      "--enable",
      "react-devtools",
      "--init-script",
      "./setup.js",
      "--init-script",
      "./auth.js",
    ]);
    expect(buildArgs("snapshot", { urls: true, compact: true, depth: 5, selector: "#main" })).toEqual([
      "snapshot",
      "-i",
      "--urls",
      "--compact",
      "--depth",
      "5",
      "--selector",
      "#main",
    ]);
    expect(buildArgs("click", { selector: "@e3", newTab: true })).toEqual([
      "click",
      "@e3",
      "--new-tab",
    ]);
    expect(buildArgs("screenshot", {
      screenshotDir: "./shots",
      screenshotFormat: "jpeg",
    })).toEqual([
      "screenshot",
      "--screenshot-dir",
      "./shots",
      "--screenshot-format",
      "jpeg",
    ]);
    expect(
      buildArgs("screenshot", {
        path: "./page.jpg",
        screenshotDir: "./shots",
        screenshotQuality: 80,
        screenshotFormat: "jpeg",
      }),
    ).toEqual([
      "screenshot",
      "./page.jpg",
      "--screenshot-dir",
      "./shots",
      "--screenshot-quality",
      "80",
      "--screenshot-format",
      "jpeg",
    ]);
  });

  test("builds hover, dblclick, check, uncheck, select, upload, and download commands", () => {
    expect(buildArgs("hover", { selector: "@e3", session: "session-a" })).toEqual([
      "hover",
      "--session",
      "session-a",
      "@e3",
    ]);
    expect(buildArgs("dblclick", { selector: "#row-1", session: "session-a" })).toEqual([
      "dblclick",
      "--session",
      "session-a",
      "#row-1",
    ]);
    expect(buildArgs("check", { selector: "#terms", session: "session-a" })).toEqual([
      "check",
      "--session",
      "session-a",
      "#terms",
    ]);
    expect(buildArgs("uncheck", { selector: "#promo", session: "session-a" })).toEqual([
      "uncheck",
      "--session",
      "session-a",
      "#promo",
    ]);
    expect(
      buildArgs("select", {
        selector: "#country",
        values: ["US", "CA"],
        session: "session-a",
      }),
    ).toEqual([
      "select",
      "--session",
      "session-a",
      "#country",
      "US",
      "CA",
    ]);
    expect(
      buildArgs("upload", {
        selector: "#file-input",
        files: ["./doc.pdf", "./image.png"],
        session: "session-a",
      }),
    ).toEqual([
      "upload",
      "--session",
      "session-a",
      "#file-input",
      "./doc.pdf",
      "./image.png",
    ]);
    expect(
      buildArgs("download", {
        selector: "#download-btn",
        path: "./report.pdf",
        session: "session-a",
      }),
    ).toEqual([
      "download",
      "--session",
      "session-a",
      "#download-btn",
      "./report.pdf",
    ]);
  });

  test("omits session and allowedDomains for non-session-scoped tools", () => {
    expect(buildArgs("hover", { selector: "@e3" })).toEqual(["hover", "@e3"]);
    expect(buildArgs("download", { selector: "#link", path: "./out.zip" })).toEqual([
      "download",
      "#link",
      "./out.zip",
    ]);
  });

  test("validates upload paths against the session working directory", async () => {
    const cwd = "/worktrees/project";
    expect(await validateUploadPath("./doc.pdf", cwd)).toBe(
      "/worktrees/project/doc.pdf",
    );
    expect(await validateUploadPath("sub dir/file name.txt", cwd)).toBe(
      "/worktrees/project/sub dir/file name.txt",
    );
    const traversal = await validateUploadPath("../../etc/passwd", cwd);
    expect(typeof traversal).toBe("object");
    expect(traversal).toMatchObject({
      code: "path_traversal",
      details: { cwd: "/worktrees/project" },
    });
    const unsafe = await validateUploadPath("/etc/passwd", cwd);
    expect(typeof unsafe).toBe("object");
    expect(unsafe).toMatchObject({
      code: "unsafe_absolute_path",
      details: { cwd: "/worktrees/project" },
    });
    expect(await validateUploadPath("./file,with,commas.txt", cwd)).toBe(
      "/worktrees/project/file,with,commas.txt",
    );
  });

  test("validates download paths against the session working directory", async () => {
    const cwd = "/worktrees/project";
    expect(await validateDownloadPath("./report.pdf", cwd)).toBe(
      "/worktrees/project/report.pdf",
    );
    const traversal = await validateDownloadPath("../../../tmp/evil", cwd);
    expect(typeof traversal).toBe("object");
    expect(traversal).toMatchObject({
      code: "path_traversal",
    });
    const unsafe = await validateDownloadPath("/tmp/evil.pdf", cwd);
    expect(typeof unsafe).toBe("object");
    expect(unsafe).toMatchObject({
      code: "unsafe_absolute_path",
    });
  });

  test("rejects symlink paths that escape the session working directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-paths-"));
    const cwd = join(root, "cwd");
    const outside = join(root, "outside");
    await mkdir(cwd);
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(outside, join(cwd, "link"));
    try {
      const upload = await validateUploadPath("link/secret.txt", cwd);
      const download = await validateDownloadPath("link/new.txt", cwd);
      expect(upload).toMatchObject({ code: "path_traversal" });
      expect(download).toMatchObject({ code: "path_traversal" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves symlink traversal semantics before resolving parent segments", async () => {
    const root = await mkdtemp(join(tmpdir(), "browser-paths-parent-"));
    const cwd = join(root, "cwd");
    const outside = join(root, "outside");
    await mkdir(cwd);
    await mkdir(outside);
    await writeFile(join(root, "secret.txt"), "secret");
    await symlink(outside, join(cwd, "link"));
    try {
      const result = await validateUploadPath("link/../secret.txt", cwd);
      expect(result).toMatchObject({ code: "path_traversal" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("agent-browser backend derives unscoped text from an accessibility snapshot", async () => {
    const fakeBrowser = join(process.cwd(), `.agent-browser-snapshot-${randomUUID()}.sh`);
    const originalBin = process.env.WEB_BROWSER_TOOL_BIN;
    await writeFile(
      fakeBrowser,
      '#!/bin/sh\nif [ "$1" = "snapshot" ]; then printf \'snapshot-text\\n\'; else printf \'unexpected-command\\n\'; fi\n',
    );
    await chmod(fakeBrowser, 0o755);
    try {
      process.env.WEB_BROWSER_TOOL_BIN = fakeBrowser;
      const result = await agentBrowserBackend.execute(
        { tool: "get", args: { what: "text" } },
        { cwd: process.cwd(), sessionId: "test" },
      );
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        text: "snapshot-text\n",
        source: "accessibility-snapshot",
      });
    } finally {
      if (originalBin === undefined) delete process.env.WEB_BROWSER_TOOL_BIN;
      else process.env.WEB_BROWSER_TOOL_BIN = originalBin;
      await rm(fakeBrowser, { force: true });
    }
  });

  test("agent-browser backend rejects missing required interaction arguments", async () => {
    const originalBin = process.env.WEB_BROWSER_TOOL_BIN;
    try {
      process.env.WEB_BROWSER_TOOL_BIN = "/bin/true";
      for (const request of [
        { tool: "eval", args: {} },
        { tool: "hover", args: {} },
        { tool: "select", args: { selector: "#country", values: ["US", 123] } },
        { tool: "upload", args: { selector: "#file", files: [] } },
        { tool: "download", args: { selector: "#link" } },
      ] as const) {
        const result = await agentBrowserBackend.execute(request, {
          cwd: "/worktrees/project",
          sessionId: "test",
        });
        expect(result.errorCode).toBe("invalid_args");
      }
    } finally {
      if (originalBin === undefined) delete process.env.WEB_BROWSER_TOOL_BIN;
      else process.env.WEB_BROWSER_TOOL_BIN = originalBin;
    }
  });

  test("agent-browser backend rejects upload path traversal", async () => {
    const fakeBrowser = join(tmpdir(), `agent-browser-fake-${randomUUID()}.sh`);
    await writeFile(fakeBrowser, "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n");
    await chmod(fakeBrowser, 0o755);
    const originalBin = process.env.WEB_BROWSER_TOOL_BIN;
    try {
      process.env.WEB_BROWSER_TOOL_BIN = fakeBrowser;
      const result = await agentBrowserBackend.execute(
        { tool: "upload", args: { selector: "#file", files: ["../../etc/passwd"] } },
        { cwd: "/worktrees/project", sessionId: "test" },
      );
      expect(result.errorCode).toBe("path_traversal");
      expect(result.error).toContain("escape");
    } finally {
      if (originalBin === undefined) delete process.env.WEB_BROWSER_TOOL_BIN;
      else process.env.WEB_BROWSER_TOOL_BIN = originalBin;
      await rm(fakeBrowser, { force: true });
    }
  });

  test("agent-browser backend rejects download absolute paths outside the cwd", async () => {
    const fakeBrowser = join(tmpdir(), `agent-browser-fake-${randomUUID()}.sh`);
    await writeFile(fakeBrowser, "#!/bin/sh\nprintf '%s\\n' '{\"ok\":true}'\n");
    await chmod(fakeBrowser, 0o755);
    const originalBin = process.env.WEB_BROWSER_TOOL_BIN;
    try {
      process.env.WEB_BROWSER_TOOL_BIN = fakeBrowser;
      const result = await agentBrowserBackend.execute(
        { tool: "download", args: { selector: "#link", path: "/etc/passwd" } },
        { cwd: "/worktrees/project", sessionId: "test" },
      );
      expect(result.errorCode).toBe("unsafe_absolute_path");
      expect(result.error).toContain("outside the session working directory");
    } finally {
      if (originalBin === undefined) delete process.env.WEB_BROWSER_TOOL_BIN;
      else process.env.WEB_BROWSER_TOOL_BIN = originalBin;
      await rm(fakeBrowser, { force: true });
    }
  });
});
