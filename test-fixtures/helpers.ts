import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Shared helpers for deterministic browser compatibility coverage.
 *
 * The fixture page exercises real checkbox/select controls, valid
 * upload/download paths, and a delayed marker for wait-state behavior.
 * Adapter tests drive both backends through mocked child-process/CLI seams
 * (WEB_BROWSER_TOOL_BIN / WEB_BROWSER_TOOL_ORCA_BIN), so no live browser or
 * Orca runtime is required. Serve the fixture over loopback HTTP only when a
 * test needs the page itself; adapter tests never need it.
 */

export const COMPATIBILITY_FIXTURE_CONTROLS = {
  checkbox: "#terms",
  select: "#country",
  selectValues: ["US", "CA"],
  fileInput: "#file-input",
  downloadTrigger: "#download-btn",
  downloadRoute: "/download/report.txt",
  delayedMarker: "#delayed-ready",
  statusText: "Ready",
} as const;

export const COMPATIBILITY_DOWNLOAD_BYTES = "compatibility fixture download\n";

export function fixtureFilePath(): string {
  return join(new URL(".", import.meta.url).pathname, "compatibility.html");
}

export type FixtureServer = {
  baseUrl: string;
  close: () => void;
};

/**
 * Serve the compatibility fixture over loopback HTTP.
 *
 * Port 0 works outside nono; inside nono the kernel wildcard bind is not
 * authorized, so fall back to reviewed fixed ports with a small retry range.
 */
export async function serveCompatibilityFixture(): Promise<FixtureServer> {
  const html = await readFile(fixtureFilePath(), "utf8");
  const fetchHandler = (request: Request): Response => {
    const path = new URL(request.url).pathname;
    if (path === "/download/report.txt") {
      return new Response(COMPATIBILITY_DOWNLOAD_BYTES, {
        headers: {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="report.txt"',
        },
      });
    }
    if (path === "/" || path === "/compatibility.html") {
      return new Response(html, { headers: { "content-type": "text/html" } });
    }
    return new Response("not found", { status: 404 });
  };
  const candidates = process.env.NONO_CAP_FILE ? [19877, 19878, 19879] : [0];
  let lastError: unknown;
  for (const port of candidates) {
    try {
      const server = Bun.serve({ port, fetch: fetchHandler });
      return {
        baseUrl: `http://127.0.0.1:${server.port}`,
        close: () => server.stop(),
      };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("could not bind the compatibility fixture server");
}

export type FakeCli = {
  bin: string;
  record: string;
};

async function writeExecutable(path: string, script: string): Promise<void> {
  await writeFile(path, script, { mode: 0o755 });
  await chmod(path, 0o755);
}

/**
 * Fake agent-browser CLI: records argv lines to $FAKE_RECORD and returns
 * canned success output. The snapshot branch returns accessibility text so
 * unscoped `get text` derivation works through the mocked seam.
 */
export async function writeAgentBrowserFake(root: string): Promise<FakeCli> {
  const bin = join(root, "agent-browser-fake.sh");
  const record = join(root, "agent-browser-args.log");
  await writeFile(record, "");
  await writeExecutable(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_RECORD"
case "$1" in
  snapshot) printf 'role="heading" name="Compatibility fixture"\\nrole="checkbox" name="Accept the terms"\\n' ;;
  *) printf '{"ok":true}\\n' ;;
esac
`,
  );
  return { bin, record };
}

/**
 * Fake orca-ide CLI: records argv lines to $FAKE_RECORD and returns canned
 * Orca JSON envelopes. The screenshot branch returns a tiny valid PNG so
 * screenshot normalization writes a real file through the mocked seam.
 */
export async function writeOrcaFake(root: string): Promise<FakeCli> {
  const bin = join(root, "orca-fake.sh");
  const record = join(root, "orca-args.log");
  await writeFile(record, "");
  await writeExecutable(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_RECORD"
case "$*" in
  *"--what value"*) printf '%s\\n' '{"ok":true,"result":{"value":"Alice"}}' ;;
  *)
    case "$1" in
      tab) printf '%s\\n' '{"ok":true,"result":{"pageId":"page-9"}}' ;;
      screenshot|full-screenshot) printf '%s\\n' '{"ok":true,"result":{"image":"data:image/png;base64,iVBORw0KGgo="}}' ;;
      snapshot) printf '%s\\n' '{"ok":true,"result":{"snapshot":"heading Compatibility fixture"}}' ;;
      *) printf '%s\\n' '{"ok":true,"result":{"status":"ok"}}' ;;
    esac
    ;;
esac
`,
  );
  return { bin, record };
}

export async function readRecordedArgs(record: string): Promise<string[]> {
  const content = await readFile(record, "utf8");
  return content.split("\n").filter((line) => line.length > 0);
}

/**
 * Run `fn` with the given env vars applied, restoring the previous values
 * (including unset) afterwards. Keeps CLI-seam overrides isolated per test.
 */
export async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(vars)) {
    previous.set(key, process.env[key]);
    const value = vars[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
