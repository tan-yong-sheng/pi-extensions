import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  agentBrowserBackend,
  cleanupBrowserSessions,
} from "./agent-browser.ts";
import {
  backendForName,
  selectBrowserBackend,
} from "../backend.ts";
import {
  cleanupOrcaTabs,
  orcaBrowserBackend,
  orcaCapabilities,
  resolveOrcaTarget,
} from "./orca.ts";
import { agentBrowserCapabilities } from "./agent-browser.ts";
import {
  COMPATIBILITY_DOWNLOAD_BYTES,
  COMPATIBILITY_FIXTURE_CONTROLS,
  readRecordedArgs,
  serveCompatibilityFixture,
  withEnv,
  writeAgentBrowserFake,
  writeOrcaFake,
} from "../test-fixtures/helpers.ts";

const CONTROLS = COMPATIBILITY_FIXTURE_CONTROLS;

async function isolatedRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function cleanupRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

describe("compatibility fixture", () => {
  test("serves real controls, wait-state marker script, and download bytes", async () => {
    const server = await serveCompatibilityFixture();
    try {
      const page = await (await fetch(`${server.baseUrl}/compatibility.html`)).text();
      expect(page).toContain(`id="terms"`);
      expect(page).toContain(`id="country"`);
      expect(page).toContain(`id="file-input"`);
      expect(page).toContain(`id="download-btn"`);
      // The delayed wait-state marker is created by script after load, so the
      // static page carries its creation script and mount point instead.
      expect(page).toContain(`id="delayed-slot"`);
      expect(page).toContain(`marker.id = "delayed-ready"`);
      const download = await fetch(`${server.baseUrl}${CONTROLS.downloadRoute}`);
      expect(download.headers.get("content-disposition")).toContain("attachment");
      expect(await download.text()).toBe(COMPATIBILITY_DOWNLOAD_BYTES);
    } finally {
      server.close();
    }
  });
});

describe("agent-browser compatibility translation (mocked CLI)", () => {
  test("check, uncheck, select, upload, and download reach the CLI", async () => {
    const root = await isolatedRoot("compat-ab-");
    const stateRoot = join(root, "state");
    const cwd = join(root, "cwd");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "doc.pdf"), "fixture upload\n");
    const fake = await writeAgentBrowserFake(root);
    const session = `compat-ab-${Date.now()}`;
    await withEnv({
      WEB_BROWSER_TOOL_BIN: fake.bin,
      WEB_BROWSER_TOOL_CDP_MODE: "daemon",
      WEB_BROWSER_TOOL_STATE_DIR: stateRoot,
      FAKE_RECORD: fake.record,
    }, async () => {
      try {
        const context = { cwd, sessionId: `owner-${session}` };
        for (const request of [
          { tool: "check", args: { session, selector: CONTROLS.checkbox } },
          { tool: "uncheck", args: { session, selector: CONTROLS.checkbox } },
          { tool: "select", args: { session, selector: CONTROLS.select, values: ["US"] } },
          { tool: "upload", args: { session, selector: CONTROLS.fileInput, files: ["./doc.pdf"] } },
          { tool: "download", args: { session, selector: CONTROLS.downloadTrigger, path: "./report.pdf" } },
        ] as const) {
          const result = await agentBrowserBackend.execute(request, context);
          expect(result.code).toBe(0);
        }
        const recorded = await readRecordedArgs(fake.record);
        expect(recorded.some((line) => line.includes("check") && line.includes(CONTROLS.checkbox))).toBe(true);
        expect(recorded.some((line) => line.includes("uncheck") && line.includes(CONTROLS.checkbox))).toBe(true);
        expect(recorded.some((line) => line.includes("select") && line.includes(CONTROLS.select) && line.includes("US"))).toBe(true);
        expect(recorded.some((line) => line.includes("upload") && line.includes("doc.pdf"))).toBe(true);
        expect(recorded.some((line) => line.includes("download") && line.includes("report.pdf"))).toBe(true);
      } finally {
        await cleanupBrowserSessions(cwd);
      }
    });
    await cleanupRoot(root);
  });

  test("wait states translate without losing the session", async () => {
    const root = await isolatedRoot("compat-ab-wait-");
    const fake = await writeAgentBrowserFake(root);
    await withEnv({
      WEB_BROWSER_TOOL_BIN: fake.bin,
      WEB_BROWSER_TOOL_CDP_MODE: "daemon",
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd: root, sessionId: "wait-owner" };
      const cases = [
        { tool: "wait", args: { session: "s", selector: CONTROLS.delayedMarker, state: "visible" } },
        { tool: "wait", args: { session: "s", selector: "#spinner", state: "hidden" } },
        { tool: "wait", args: { session: "s", milliseconds: 300 } },
        { tool: "wait", args: { session: "s", text: CONTROLS.statusText } },
        { tool: "wait", args: { session: "s", url: "**/dashboard" } },
        { tool: "wait", args: { session: "s", load: "networkidle" } },
        { tool: "wait", args: { session: "s", function: "window.appReady === true" } },
        { tool: "wait", args: { session: "s", downloadPath: "./report.pdf", timeout: 5000 } },
      ] as const;
      for (const request of cases) {
        expect((await agentBrowserBackend.execute(request, context)).code).toBe(0);
      }
      const recorded = await readRecordedArgs(fake.record);
      expect(recorded.some((line) => line.includes(`${CONTROLS.delayedMarker} --state visible`))).toBe(true);
      expect(recorded.some((line) => line.includes("--text Ready"))).toBe(true);
      expect(recorded.some((line) => line.includes("--download ./report.pdf"))).toBe(true);
    });
    await cleanupRoot(root);
  });

  test("rejects invalid interaction arguments before spawning", async () => {
    const root = await isolatedRoot("compat-ab-args-");
    const fake = await writeAgentBrowserFake(root);
    await withEnv({
      WEB_BROWSER_TOOL_BIN: fake.bin,
      WEB_BROWSER_TOOL_CDP_MODE: "daemon",
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd: root, sessionId: "args-owner" };
      for (const request of [
        { tool: "check", args: { session: "s" } },
        { tool: "uncheck", args: { session: "s" } },
        { tool: "select", args: { session: "s", selector: CONTROLS.select, values: ["US", 7] } },
        { tool: "upload", args: { session: "s", selector: CONTROLS.fileInput, files: ["./a.pdf", ""] } },
      ] as const) {
        expect((await agentBrowserBackend.execute(request, context)).errorCode).toBe("invalid_args");
      }
      expect(await readRecordedArgs(fake.record)).toEqual([]);
    });
    await cleanupRoot(root);
  });

  test("accepts comma paths that Orca must reject", async () => {
    const root = await isolatedRoot("compat-ab-comma-");
    const cwd = join(root, "cwd");
    await mkdir(cwd, { recursive: true });
    const fake = await writeAgentBrowserFake(root);
    await withEnv({
      WEB_BROWSER_TOOL_BIN: fake.bin,
      WEB_BROWSER_TOOL_CDP_MODE: "daemon",
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const result = await agentBrowserBackend.execute(
        { tool: "upload", args: { session: "s", selector: CONTROLS.fileInput, files: ["./doc,comma.pdf"] } },
        { cwd, sessionId: "comma-owner" },
      );
      expect(result.code).toBe(0);
      expect((await readRecordedArgs(fake.record)).some((line) => line.includes("doc,comma.pdf"))).toBe(true);
    });
    await cleanupRoot(root);
  });
});

describe("orca compatibility translation (mocked CLI)", () => {
  test("check, uncheck, select, upload, and download target the owned tab", async () => {
    const root = await isolatedRoot("compat-orca-");
    const cwd = join(root, "cwd");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "doc.pdf"), "fixture upload\n");
    const fake = await writeOrcaFake(root);
    const session = `compat-orca-${Date.now()}`;
    const target = resolveOrcaTarget(cwd);
    await withEnv({
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd, sessionId: `owner-${session}` };
      try {
        expect((await orcaBrowserBackend.execute(
          { tool: "open", args: { session, url: "about:blank" } },
          context,
        )).code).toBe(0);
        for (const request of [
          { tool: "check", args: { session, selector: CONTROLS.checkbox } },
          { tool: "uncheck", args: { session, selector: CONTROLS.checkbox } },
          { tool: "select", args: { session, selector: CONTROLS.select, values: ["US"] } },
          { tool: "upload", args: { session, selector: CONTROLS.fileInput, files: ["./doc.pdf"] } },
          { tool: "download", args: { session, selector: CONTROLS.downloadTrigger, path: "./report.pdf" } },
        ] as const) {
          const result = await orcaBrowserBackend.execute(request, context);
          expect(result.code).toBe(0);
        }
        const recorded = await readRecordedArgs(fake.record);
        for (const line of recorded.filter((entry) => !entry.startsWith("tab "))) {
          expect(line).toContain(`--worktree ${target.worktree}`);
          expect(line).toContain("--page page-9");
          expect(line).toContain("--json");
        }
        expect(recorded.some((line) => line.startsWith("check --element #terms"))).toBe(true);
        expect(recorded.some((line) => line.startsWith("uncheck --element #terms"))).toBe(true);
        expect(recorded.some((line) => line.includes("select --element #country --value US"))).toBe(true);
        expect(recorded.some((line) => line.includes("upload --element #file-input --files"))).toBe(true);
        expect(recorded.some((line) => line.includes("download --selector #download-btn --path"))).toBe(true);
      } finally {
        await orcaBrowserBackend.execute({ tool: "close", args: { session } }, context);
        await cleanupOrcaTabs();
      }
    });
    await cleanupRoot(root);
  });

  test("type composes get plus fill for append and fill alone for clear", async () => {
    const root = await isolatedRoot("compat-orca-type-");
    const fake = await writeOrcaFake(root);
    const session = `compat-orca-type-${Date.now()}`;
    await withEnv({
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd: root, sessionId: `owner-${session}` };
      try {
        expect((await orcaBrowserBackend.execute(
          { tool: "open", args: { session, url: "about:blank" } },
          context,
        )).code).toBe(0);
        await writeFile(fake.record, "");
        const cleared = await orcaBrowserBackend.execute(
          { tool: "type", args: { session, selector: "#name", text: "Alice", clear: true } },
          context,
        );
        expect(cleared.code).toBe(0);
        expect(JSON.parse(cleared.stdout)).toEqual({ typed: true });
        let recorded = await readRecordedArgs(fake.record);
        expect(recorded.some((line) => line.includes("--what value"))).toBe(false);
        expect(recorded.some((line) => line.includes("fill --element #name --value Alice"))).toBe(true);

        await writeFile(fake.record, "");
        const appended = await orcaBrowserBackend.execute(
          { tool: "type", args: { session, selector: "#name", text: " Bob", clear: false } },
          context,
        );
        expect(appended.code).toBe(0);
        recorded = await readRecordedArgs(fake.record);
        expect(recorded.some((line) => line.includes("--what value"))).toBe(true);
        expect(recorded.some((line) => line.includes("fill --element #name --value Alice Bob"))).toBe(true);
      } finally {
        await orcaBrowserBackend.execute({ tool: "close", args: { session } }, context);
        await cleanupOrcaTabs();
      }
    });
    await cleanupRoot(root);
  });

  test("unscoped get text derives from the owned tab snapshot", async () => {
    const root = await isolatedRoot("compat-orca-get-");
    const fake = await writeOrcaFake(root);
    const session = `compat-orca-get-${Date.now()}`;
    await withEnv({
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd: root, sessionId: `owner-${session}` };
      try {
        expect((await orcaBrowserBackend.execute(
          { tool: "open", args: { session, url: "about:blank" } },
          context,
        )).code).toBe(0);
        const result = await orcaBrowserBackend.execute(
          { tool: "get", args: { session, what: "text" } },
          context,
        );
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          text: "heading Compatibility fixture",
          source: "accessibility-snapshot",
        });
      } finally {
        await orcaBrowserBackend.execute({ tool: "close", args: { session } }, context);
        await cleanupOrcaTabs();
      }
    });
    await cleanupRoot(root);
  });

  test("passes visible and hidden waits through and rejects download and detached waits", async () => {
    const root = await isolatedRoot("compat-orca-wait-");
    const fake = await writeOrcaFake(root);
    const session = `compat-orca-wait-${Date.now()}`;
    await withEnv({
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      WEB_BROWSER_TOOL_STATE_DIR: join(root, "state"),
      FAKE_RECORD: fake.record,
    }, async () => {
      const context = { cwd: root, sessionId: `owner-${session}` };
      try {
        expect((await orcaBrowserBackend.execute(
          { tool: "open", args: { session, url: "about:blank" } },
          context,
        )).code).toBe(0);
        await writeFile(fake.record, "");
        for (const state of ["visible", "hidden"]) {
          const result = await orcaBrowserBackend.execute(
            { tool: "wait", args: { session, selector: CONTROLS.delayedMarker, state } },
            context,
          );
          expect(result.code).toBe(0);
        }
        const recorded = await readRecordedArgs(fake.record);
        expect(recorded.some((line) => line.includes("--state visible"))).toBe(true);
        expect(recorded.some((line) => line.includes("--state hidden"))).toBe(true);
        for (const args of [
          { session, download: true },
          { session, downloadPath: "./report.pdf" },
          { session, selector: "#spinner", state: "detached" },
        ]) {
          expect((await orcaBrowserBackend.execute({ tool: "wait", args }, context)).errorCode).toBe("unsupported");
        }
      } finally {
        await orcaBrowserBackend.execute({ tool: "close", args: { session } }, context);
        await cleanupOrcaTabs();
      }
    });
    await cleanupRoot(root);
  });
});

describe("backend selection and capability contract", () => {
  test("selects both adapters where the runtime permits", async () => {
    const root = await isolatedRoot("compat-select-");
    const fake = await writeOrcaFake(root);
    await withEnv({
      WEB_BROWSER_TOOL_BACKEND: "agent-browser",
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      FAKE_RECORD: fake.record,
    }, async () => {
      expect((await selectBrowserBackend(root)).name).toBe("agent-browser");
      expect(backendForName("orca").name).toBe("orca");
      expect(backendForName("agent-browser").name).toBe("agent-browser");
    });
    await withEnv({
      WEB_BROWSER_TOOL_BACKEND: undefined,
      ORCA_WORKTREE_ID: "compat-worktree",
      ORCA_WORKSPACE_ID: undefined,
      WEB_BROWSER_TOOL_ORCA_BIN: fake.bin,
      FAKE_RECORD: fake.record,
    }, async () => {
      expect((await selectBrowserBackend(root)).name).toBe("orca");
    });
    await withEnv({
      WEB_BROWSER_TOOL_BACKEND: undefined,
      ORCA_WORKTREE_ID: undefined,
      ORCA_WORKSPACE_ID: undefined,
    }, async () => {
      expect((await selectBrowserBackend(root)).name).toBe("agent-browser");
    });
    await cleanupRoot(root);
  });

  test("advertises full agent-browser coverage and partial Orca file tools", () => {
    expect(agentBrowserCapabilities.lifecycle).toBe("process");
    for (const tool of ["check", "select", "upload", "download", "wait"] as const) {
      expect(agentBrowserCapabilities.tools[tool]).toBe("full");
    }
    expect(orcaCapabilities.lifecycle).toBe("tab");
    expect(orcaCapabilities.tools.select).toBe("partial");
    expect(orcaCapabilities.tools.upload).toBe("partial");
    expect(orcaCapabilities.tools.download).toBe("partial");
    expect(orcaCapabilities.tools.read).toBe("unsupported");
    expect(orcaCapabilities.tools.state).toBe("unsupported");
  });
});
