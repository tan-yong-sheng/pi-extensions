import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  agentBrowserBackend,
  cleanupBrowserSessions,
  resolvedBrowser,
} from "./agent-browser.ts";
import {
  cleanupOrcaTabs,
  orcaBrowserBackend,
  orcaRuntimeAvailable,
  resolveOrca,
} from "./orca.ts";
import {
  COMPATIBILITY_DOWNLOAD_BYTES,
  COMPATIBILITY_FIXTURE_CONTROLS,
  fixtureFilePath,
  serveCompatibilityFixture,
  withEnv,
} from "../test-fixtures/helpers.ts";

const CONTROLS = COMPATIBILITY_FIXTURE_CONTROLS;

// Each live case is bounded so a regression fails fast instead of hanging a
// suite on a real browser. Cases exceed the bound only by explicit failure.
const LIVE_TIMEOUT_MS = 30_000;

const liveAvailable = Boolean(resolvedBrowser());

async function orcaLiveAvailable(): Promise<boolean> {
  if (!resolveOrca()) return false;
  try {
    return await orcaRuntimeAvailable();
  } catch {
    return false;
  }
}

describe("compatibility fixture (live, bounded)", () => {
  test(
    "drives real checkbox, select, upload, download, and wait states",
    async () => {
      if (!liveAvailable) {
        console.log("skip: agent-browser CLI not installed");
        return;
      }
      const root = await mkdtemp(join(tmpdir(), "compat-live-"));
      await cp(fixtureFilePath(), join(root, "compatibility.html"));
      await writeFile(join(root, "upload.txt"), "hello upload\n");
      const server = await serveCompatibilityFixture();
      const session = `compat-live-${Date.now()}`;
      const context = { cwd: root, sessionId: `owner-${session}` };
      try {
        const open = await agentBrowserBackend.execute(
          { tool: "open", args: { session, url: `${server.baseUrl}/compatibility.html` } },
          context,
        );
        expect(open.code).toBe(0);

        const snapshot = await agentBrowserBackend.execute(
          { tool: "snapshot", args: { session } },
          context,
        );
        expect(snapshot.code).toBe(0);
        expect(snapshot.stdout).toContain("Compatibility fixture");
        expect(snapshot.stdout).toContain("checkbox");

        // The delayed marker appears ~300ms after load; the visible-state wait
        // must observe the transition rather than time out.
        const wait = await agentBrowserBackend.execute(
          { tool: "wait", args: { session, selector: CONTROLS.delayedMarker, state: "visible", timeout: 10_000 } },
          context,
        );
        expect(wait.code).toBe(0);

        expect((await agentBrowserBackend.execute(
          { tool: "check", args: { session, selector: CONTROLS.checkbox } },
          context,
        )).code).toBe(0);
        const checked = await agentBrowserBackend.execute(
          { tool: "get", args: { session, what: "value", selector: CONTROLS.checkbox } },
          context,
        );
        expect(checked.code).toBe(0);
        expect(checked.stdout).toContain("on");

        expect((await agentBrowserBackend.execute(
          { tool: "uncheck", args: { session, selector: CONTROLS.checkbox } },
          context,
        )).code).toBe(0);

        expect((await agentBrowserBackend.execute(
          { tool: "select", args: { session, selector: CONTROLS.select, values: ["CA"] } },
          context,
        )).code).toBe(0);
        const selected = await agentBrowserBackend.execute(
          { tool: "get", args: { session, what: "value", selector: CONTROLS.select } },
          context,
        );
        expect(selected.code).toBe(0);
        expect(selected.stdout).toContain("CA");

        expect((await agentBrowserBackend.execute(
          { tool: "upload", args: { session, selector: CONTROLS.fileInput, files: ["./upload.txt"] } },
          context,
        )).code).toBe(0);
        const uploaded = await agentBrowserBackend.execute(
          { tool: "get", args: { session, what: "value", selector: CONTROLS.fileInput } },
          context,
        );
        expect(uploaded.code).toBe(0);
        expect(uploaded.stdout).toContain("upload.txt");

        expect((await agentBrowserBackend.execute(
          { tool: "download", args: { session, selector: CONTROLS.downloadTrigger, path: "./report.txt" } },
          context,
        )).code).toBe(0);
        expect(await readFile(join(root, "report.txt"), "utf8")).toBe(
          COMPATIBILITY_DOWNLOAD_BYTES,
        );
      } finally {
        server.close();
        await withEnv({ WEB_BROWSER_TOOL_CDP_MODE: "daemon" }, async () => {
          await agentBrowserBackend.execute({ tool: "close", args: { session } }, context);
          await cleanupBrowserSessions(root);
        });
        await rm(root, { recursive: true, force: true });
      }
    },
    LIVE_TIMEOUT_MS,
  );

  test(
    "drives real checkbox, select, and wait states through Orca",
    async () => {
      if (!(await orcaLiveAvailable())) {
        console.log("skip: Orca runtime unavailable");
        return;
      }
      const root = await mkdtemp(join(tmpdir(), "compat-orca-live-"));
      const server = await serveCompatibilityFixture();
      const session = `compat-orca-live-${Date.now()}`;
      const context = { cwd: root, sessionId: `owner-${session}` };
      try {
        const open = await orcaBrowserBackend.execute(
          { tool: "open", args: { session, url: `${server.baseUrl}/compatibility.html` } },
          context,
        );
        expect(open.code).toBe(0);

        const snapshot = await orcaBrowserBackend.execute(
          { tool: "snapshot", args: { session } },
          context,
        );
        expect(snapshot.code).toBe(0);
        expect(snapshot.stdout).toContain("Compatibility fixture");

        expect((await orcaBrowserBackend.execute(
          { tool: "check", args: { session, selector: CONTROLS.checkbox } },
          context,
        )).code).toBe(0);
        expect((await orcaBrowserBackend.execute(
          { tool: "select", args: { session, selector: CONTROLS.select, values: ["CA"] } },
          context,
        )).code).toBe(0);

        // Orca waits for a state transition, so the delayed marker (created
        // ~300ms after load) must resolve the visible-state wait.
        const wait = await orcaBrowserBackend.execute(
          { tool: "wait", args: { session, selector: CONTROLS.delayedMarker, state: "visible", timeout: 10_000 } },
          context,
        );
        expect(wait.code).toBe(0);
      } finally {
        server.close();
        await orcaBrowserBackend.execute({ tool: "close", args: { session } }, context);
        await cleanupOrcaTabs();
        await rm(root, { recursive: true, force: true });
      }
    },
    LIVE_TIMEOUT_MS,
  );
});
