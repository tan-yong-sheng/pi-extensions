import { randomUUID, createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { positiveLimit } from "../lib/prompt-cache.ts";
import { resolveExecutable } from "../lib/resolve-bin.ts";
import { runChildProcess } from "./process-runner.ts";
import {
  TOOL_NAMES,
  isSessionScopedTool,
  type BrowserToolName,
} from "./catalog.ts";
import type {
  BrowserBackend,
  BrowserCommand,
  BrowserCommandContext,
  BrowserCapabilities,
} from "./protocol.ts";

export const MAX_OUTPUT_CHARS = positiveLimit(
  process.env.WEB_BROWSER_TOOL_MAX_OUTPUT_CHARS ??
    process.env.WEB_BROWSER_TOOL_MAX_OUTPUT,
  100_000,
);
export const MAX_IMAGE_BYTES = positiveLimit(
  process.env.WEB_BROWSER_TOOL_MAX_IMAGE_BYTES,
  5_000_000,
);
const configuredTimeout = Number(
  process.env.WEB_BROWSER_TOOL_TIMEOUT_MS || 60_000,
);
export const TIMEOUT_MS =
  Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : 60_000;
export const INSTALL_HINT =
  "Install agent-browser or set WEB_BROWSER_TOOL_BIN to its executable path";

let browserPath: string | null | undefined;
let chromePath: string | null | undefined;

type BrowserMode = "headed" | "headless";

type ManagedBrowser = {
  session: string;
  port: number;
  userDataDir: string;
  mode?: BrowserMode;
  process?: ChildProcess;
};

type BrowserOwnership = {
  browserSession: string;
  ownerSessionId: string;
  ownerPid: number;
  browserPid?: number;
  port?: number;
  userDataDir?: string;
  mode?: BrowserMode;
};

export type BrowserFooterStatus = {
  session: string;
  state: "open" | "shared" | "unreachable" | "unknown";
  mode?: BrowserMode;
  current: boolean;
};

type BrowserFailure = {
  code: string;
  message: string;
  details: Record<string, unknown>;
};

class BrowserCommandFailure extends Error {
  readonly failure: BrowserFailure;

  constructor(failure: BrowserFailure) {
    super(failure.message);
    this.name = "BrowserCommandFailure";
    this.failure = failure;
  }
}

const managedBrowsers = new Map<string, ManagedBrowser>();
// Sessions opened by this extension instance. This covers both managed CDP
// browsers and the normal agent-browser daemon path, whose child process is
// not owned directly by this extension.
const ownedBrowserSessions = new Map<string, BrowserOwnership>();
const managedBrowserRoot = join(tmpdir(), "web-browser");

export function browserStateDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const configured = env.WEB_BROWSER_TOOL_STATE_DIR?.trim();
  if (configured) return resolve(configured);
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "web-browser");
  }
  if (platform === "darwin") return join(home, "Library", "Caches", "web-browser");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "web-browser");
}

function ownershipDirectory(): string {
  return join(browserStateDirectory(), "ownership");
}

function hasChromeArg(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.AGENT_BROWSER_ARGS ?? "")
    .split(/[\n,]/)
    .map((value) => value.trim())
    .includes(name);
}

/**
 * Nono exports NONO_CAP_FILE to sandboxed child processes for programmatic
 * capability introspection. This is the official runtime marker and avoids
 * relying on an optional user-defined session environment variable.
 */
export function isNonoSandboxed(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NONO_CAP_FILE?.trim());
}

function usesNoSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  return hasChromeArg("--no-sandbox", env) || isNonoSandboxed(env);
}

/**
 * Add the sandbox-required browser flag only to agent-browser child processes.
 * The Pi process environment is left unchanged, preserving Chrome sandboxing
 * outside nono and avoiding a global security downgrade.
 */
export function browserEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnv = { ...env };
  if (isNonoSandboxed(env) && !hasChromeArg("--no-sandbox", env)) {
    childEnv.AGENT_BROWSER_ARGS = env.AGENT_BROWSER_ARGS
      ? `${env.AGENT_BROWSER_ARGS}\n--no-sandbox`
      : "--no-sandbox";
  }
  return childEnv;
}

export function usesFixedCdpMode(): boolean {
  // Fixed-CDP is the default so sandboxed and unsandboxed Pi processes use the
  // same worktree browser. The daemon path remains an explicit escape hatch.
  return process.env.WEB_BROWSER_TOOL_CDP_MODE !== "daemon" || usesNoSandbox();
}

function sessionHash(session: string): string {
  return createHash("sha256").update(session).digest("hex").slice(0, 20);
}

function ownershipPath(ownerSessionId: string, browserSession: string): string {
  return join(
    ownershipDirectory(),
    `${sessionHash(`${ownerSessionId}\u0000${browserSession}`)}.json`,
  );
}

function isManagedUserDataDir(path: string | undefined): path is string {
  if (!path) return false;
  const root = `${resolve(managedBrowserRoot)}${sep}`;
  return resolve(path).startsWith(root);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseOwnership(value: unknown): BrowserOwnership | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.browserSession !== "string" ||
    typeof value.ownerSessionId !== "string" ||
    !Number.isSafeInteger(value.ownerPid)
  ) return undefined;
  return {
    browserSession: value.browserSession,
    ownerSessionId: value.ownerSessionId,
    ownerPid: value.ownerPid,
    ...(Number.isSafeInteger(value.browserPid) ? { browserPid: value.browserPid } : {}),
    ...(Number.isSafeInteger(value.port) ? { port: value.port } : {}),
    ...(typeof value.userDataDir === "string" ? { userDataDir: value.userDataDir } : {}),
    ...(value.mode === "headed" || value.mode === "headless"
      ? { mode: value.mode }
      : {}),
  };
}

async function persistOwnership(ownership: BrowserOwnership): Promise<void> {
  if (!ownership.ownerSessionId) return;
  try {
    await mkdir(ownershipDirectory(), { recursive: true });
    await writeFile(
      ownershipPath(ownership.ownerSessionId, ownership.browserSession),
      `${JSON.stringify(ownership)}\n`,
      { mode: 0o600 },
    );
  } catch (error) {
    console.error(
      `[web-browser] could not persist browser ownership: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function forgetOwnership(ownership: BrowserOwnership): Promise<void> {
  if (!ownership.ownerSessionId) return;
  try {
    await rm(ownershipPath(ownership.ownerSessionId, ownership.browserSession), {
      force: true,
    });
  } catch (error) {
    console.error(
      `[web-browser] could not remove browser ownership: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function rememberBrowserSession(
  browserSession: string,
  ownerSessionId: string | undefined,
  managed: ManagedBrowser | undefined,
  mode: BrowserMode | undefined,
): Promise<void> {
  if (!ownerSessionId) return;
  const ownership: BrowserOwnership = {
    browserSession,
    ownerSessionId,
    ownerPid: process.pid,
    ...(managed?.process.pid === undefined ? {} : { browserPid: managed.process.pid }),
    ...(managed ? { port: managed.port, userDataDir: managed.userDataDir, mode: managed.mode } : {}),
    ...(managed ? {} : mode ? { mode } : {}),
  };
  ownedBrowserSessions.set(browserSession, ownership);
  await persistOwnership(ownership);
}

async function forgetBrowserSession(browserSession: string): Promise<void> {
  const ownership = ownedBrowserSessions.get(browserSession);
  if (!ownership) return;
  ownedBrowserSessions.delete(browserSession);
  await forgetOwnership(ownership);
}

async function forgetAllBrowserSessions(): Promise<void> {
  const sessions = [...ownedBrowserSessions.keys()];
  await Promise.all(sessions.map(forgetBrowserSession));
}

async function readOwnershipRecords(browserSession?: string): Promise<BrowserOwnership[]> {
  let entries: string[];
  try {
    entries = await readdir(ownershipDirectory());
  } catch {
    return [];
  }
  const records: BrowserOwnership[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const record = parseOwnership(
        JSON.parse(await readFile(join(ownershipDirectory(), entry), "utf8")),
      );
      if (record && (!browserSession || record.browserSession === browserSession)) {
        records.push(record);
      }
    } catch {
      // Ignore incomplete records left by an interrupted write.
    }
  }
  return records;
}

async function reapStaleManagedRecords(browserSession?: string): Promise<void> {
  for (const ownership of await readOwnershipRecords(browserSession)) {
    if (processIsAlive(ownership.ownerPid)) continue;
    if (!isManagedUserDataDir(ownership.userDataDir)) continue;
    if (ownership.browserPid && processIsAlive(ownership.browserPid)) continue;
    await forgetOwnership(ownership);
    if (ownership.userDataDir) {
      await rm(ownership.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 250,
      });
    }
  }
}

const BROWSER_LOCK_STALE_MS = 30_000;

async function isStaleBrowserLock(lock: string): Promise<boolean> {
  try {
    const metadata = JSON.parse(await readFile(join(lock, "owner.json"), "utf8")) as {
      pid?: unknown;
    };
    if (typeof metadata.pid === "number" && Number.isSafeInteger(metadata.pid)) {
      return !processIsAlive(metadata.pid);
    }
  } catch {
    // Older locks have no metadata. Use their age as a conservative fallback.
  }
  try {
    const details = await stat(lock);
    return Date.now() - details.mtimeMs > BROWSER_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

async function withBrowserLock<T>(
  browserSession: string,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(ownershipDirectory(), { recursive: true });
  const lock = join(
    ownershipDirectory(),
    `${sessionHash(browserSession)}.lock`,
  );
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      await mkdir(lock);
      await writeFile(
        join(lock, "owner.json"),
        `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`,
        { mode: 0o600 },
      );
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isStaleBrowserLock(lock)) {
        await rm(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
    }
  }
  try {
    return await operation();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const CDP_PROBE_TIMEOUT_MS = 750;

async function cdpEndpointResponds(port: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CDP_PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sharedManagedBrowser(
  browserSession: string,
): Promise<ManagedBrowser | undefined> {
  for (const ownership of await readOwnershipRecords(browserSession)) {
    if (
      !ownership.port ||
      !isManagedUserDataDir(ownership.userDataDir)
    ) continue;
    try {
      if (!(await cdpEndpointResponds(ownership.port))) continue;
      return {
        session: browserSession,
        port: ownership.port,
        userDataDir: ownership.userDataDir,
        ...(ownership.mode ? { mode: ownership.mode } : {}),
      };
    } catch {
      // Try another live ownership record.
    }
  }
  return undefined;
}

async function resolveChrome(): Promise<string | null> {
  if (chromePath !== undefined) return chromePath;
  const override = process.env.WEB_BROWSER_TOOL_CHROME_BIN?.trim();
  if (override) {
    try {
      await access(override);
      chromePath = override;
      return chromePath;
    } catch {
      // Fall through to the managed agent-browser installation.
    }
  }
  const browsersDir = join(homedir(), ".agent-browser", "browsers");
  try {
    const entries = (await readdir(browsersDir)).sort().reverse();
    for (const entry of entries) {
      const candidate = join(browsersDir, entry, "chrome");
      try {
        await access(candidate);
        chromePath = candidate;
        return chromePath;
      } catch {
        // Try the next installed browser.
      }
    }
  } catch {
    // The browser may be installed system-wide instead.
  }
  chromePath = resolveExecutable({
    envVar: "WEB_BROWSER_TOOL_CHROME_BIN",
    names: ["google-chrome", "google-chrome-stable", "chromium", "chrome"],
  });
  return chromePath;
}

async function allocatePort(session: string): Promise<number> {
  const configured = process.env.WEB_BROWSER_TOOL_CDP_PORT_RANGE ?? "9500-9599";
  const match = configured.match(/^(\d+)-(\d+)$/);
  const start = match ? Number(match[1]) : 9500;
  const end = match ? Number(match[2]) : 9599;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1024 ||
    end < start ||
    end > 65535
  )
    throw new Error("WEB_BROWSER_TOOL_CDP_PORT_RANGE must be START-END within 1024-65535");
  const seed = Number.parseInt(sessionHash(session).slice(0, 8), 16);
  for (let offset = 0; offset <= end - start; offset += 1) {
    const port = start + ((seed + offset) % (end - start + 1));
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) continue;
    } catch {
      return port;
    }
  }
  throw new Error(`No available CDP port in ${start}-${end}`);
}

async function waitForChrome(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + Math.min(TIMEOUT_MS, 15_000);
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error("Chrome exited before its CDP endpoint became ready");
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  throw new Error(`Chrome CDP endpoint did not become ready on port ${port}`);
}

async function launchManagedBrowser(
  session: string,
  headed: boolean,
): Promise<ManagedBrowser> {
  const executable = await resolveChrome();
  if (!executable)
    throw new Error("Install Chrome for Testing or set WEB_BROWSER_TOOL_CHROME_BIN");
  const port = await allocatePort(session);
  const userDataDir = join(tmpdir(), "web-browser", `${sessionHash(session)}-${randomUUID()}`);
  await mkdir(userDataDir, { recursive: true });
  const launchArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(headed ? [] : ["--headless=new"]),
    ...(headed ? [] : ["--disable-gpu"]),
    ...(usesNoSandbox() ? ["--no-sandbox"] : []),
    "about:blank",
  ];
  const child = spawn(executable, launchArgs, {
    cwd: process.cwd(),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let launchStderr = "";
  child.stderr?.on("data", (data: Buffer) => {
    if (launchStderr.length < 8_000)
      launchStderr += data.toString().slice(0, 8_000 - launchStderr.length);
  });
  try {
    await waitForChrome(port, child);
  } catch (error) {
    child.kill("SIGTERM");
    await rm(userDataDir, { recursive: true, force: true });
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      launchStderr.trim() ? `${message}\n${launchStderr.trim()}` : message,
    );
  }
  const managed = { session, port, userDataDir, mode: headed ? "headed" : "headless", process: child };
  managedBrowsers.set(session, managed);
  child.once("exit", () => {
    if (managedBrowsers.get(session)?.process === child)
      managedBrowsers.delete(session);
  });
  return managed;
}

function modeName(mode: BrowserMode | undefined): string {
  return mode ?? "unknown";
}

function browserInUse(
  session: string,
  leaseCount: number,
): BrowserCommandFailure {
  return new BrowserCommandFailure({
    code: "browser_in_use",
    message:
      `browser is in use by ${leaseCount} other agent${leaseCount === 1 ? "" : "s"}; ` +
      "the shared browser was preserved",
    details: {
      browser_session: session,
      active_other_leases: leaseCount,
      suggested_action: "Wait for the other agent leases to be released, then retry.",
    },
  });
}

function modeConflict(
  session: string,
  currentMode: BrowserMode | undefined,
  requestedMode: BrowserMode,
): BrowserCommandFailure {
  return new BrowserCommandFailure({
    code: "mode_conflict",
    message:
      `browser mode conflict: existing ${modeName(currentMode)} browser is preserved; ` +
      `requested ${requestedMode}. Close the session explicitly, then retry open with headed: ${requestedMode === "headed"}.`,
    details: {
      browser_session: session,
      current_mode: modeName(currentMode),
      requested_mode: requestedMode,
      suggested_action:
        `Call web_browser_close for this session, then call web_browser_open with headed: ${requestedMode === "headed"}.`,
    },
  });
}

async function requestedModeConflict(
  session: string,
  requestedMode: BrowserMode,
): Promise<BrowserCommandFailure | undefined> {
  await reapStaleManagedRecords(session);
  const local = managedBrowsers.get(session);
  if (local && local.mode !== requestedMode) return modeConflict(session, local.mode, requestedMode);
  const records = await readOwnershipRecords(session);
  const knownModes = new Set(records.flatMap((record) => record.mode ? [record.mode] : []));
  if (knownModes.size === 1) {
    const currentMode = [...knownModes][0];
    if (currentMode !== requestedMode) return modeConflict(session, currentMode, requestedMode);
  } else if (knownModes.size > 1 || records.length > 0) {
    return modeConflict(session, undefined, requestedMode);
  }
  return undefined;
}

async function ensureManagedBrowser(
  session: string,
  requestedMode: BrowserMode | undefined,
  ownerSessionId: string | undefined,
): Promise<ManagedBrowser> {
  const existing = managedBrowsers.get(session);
  if (existing && (!existing.process || existing.process.exitCode === null)) {
    if (requestedMode && existing.mode !== requestedMode)
      throw modeConflict(session, existing.mode, requestedMode);
    if (ownerSessionId) await rememberBrowserSession(session, ownerSessionId, existing, undefined);
    return existing;
  }
  return withBrowserLock(session, async () => {
    const local = managedBrowsers.get(session);
    if (local && (!local.process || local.process.exitCode === null)) {
      if (requestedMode && local.mode !== requestedMode)
        throw modeConflict(session, local.mode, requestedMode);
      if (ownerSessionId) await rememberBrowserSession(session, ownerSessionId, local, undefined);
      return local;
    }
    const shared = await sharedManagedBrowser(session);
    if (shared && requestedMode && shared.mode !== requestedMode)
      throw modeConflict(session, shared.mode, requestedMode);
    const managed = shared ?? await launchManagedBrowser(
      session,
      requestedMode === "headed",
    );
    managedBrowsers.set(session, managed);
    await rememberBrowserSession(session, ownerSessionId, managed, undefined);
    return managed;
  });
}

async function cleanupManagedBrowser(session: string): Promise<void> {
  const managed = managedBrowsers.get(session);
  if (!managed) return;
  try {
    if (!managed.process) return;
    if (managed.process.exitCode === null) managed.process.kill("SIGTERM");
    if (managed.process.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 2_000);
        managed.process!.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    if (managed.process.exitCode === null) {
      try {
        managed.process.kill("SIGKILL");
      } catch {
        // The process may have exited between the check and kill.
      }
    }
  } finally {
    managedBrowsers.delete(session);
  }
  for (const delay of [0, 250, 750, 1500, 3000]) {
    if (delay) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
    try {
      await rm(managed.userDataDir, {
        recursive: true,
        force: true,
        maxRetries: 4,
        retryDelay: 250,
      });
      return;
    } catch (error) {
      if (delay === 3000) throw error;
    }
  }
}

async function cleanupAllManagedBrowsers(): Promise<void> {
  await Promise.all([...managedBrowsers.keys()].map(cleanupManagedBrowser));
}

async function terminateRecordedBrowser(ownership: BrowserOwnership, cwd: string): Promise<void> {
  if (ownership.browserPid && ownership.browserPid !== process.pid && processIsAlive(ownership.browserPid)) {
    try {
      process.kill(ownership.browserPid, "SIGTERM");
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && processIsAlive(ownership.browserPid)) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      }
      if (processIsAlive(ownership.browserPid)) process.kill(ownership.browserPid, "SIGKILL");
    } catch (error) {
      throw new Error(
        `could not terminate browser ${ownership.browserPid}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (isManagedUserDataDir(ownership.userDataDir)) {
    await rm(ownership.userDataDir, {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 250,
    });
    return;
  }
  if (!ownership.userDataDir) {
    const result = await closeUnmanagedBrowserSession(ownership.browserSession, cwd);
    if (result.error || result.code !== 0) {
      throw new Error(result.error || result.stderr || `exit ${result.code}`);
    }
  }
}

/**
 * Reconcile browser sessions left by a crashed Pi process.
 *
 * Only records for the resumed Pi session are considered. Live processes from
 * another Pi instance are preserved. Managed fixed-CDP records are safe to
 * reap; daemon-backed records are reported for manual cleanup because a
 * session name may have been reused by another process.
 */
export async function reconcileBrowserSessions(
  ownerSessionId: string | undefined,
  cwd = process.cwd(),
): Promise<string[]> {
  if (!ownerSessionId) return [];
  let entries: string[];
  try {
    entries = await readdir(ownershipDirectory());
  } catch {
    return [];
  }
  const failures: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    let ownership: BrowserOwnership | undefined;
    try {
      ownership = parseOwnership(
        JSON.parse(await readFile(join(ownershipDirectory(), entry), "utf8")),
      );
    } catch {
      continue;
    }
    if (!ownership || ownership.ownerSessionId !== ownerSessionId) continue;
    if (ownership.ownerPid !== process.pid && processIsAlive(ownership.ownerPid)) continue;
    if (!ownership.userDataDir || !isManagedUserDataDir(ownership.userDataDir)) {
      failures.push(
        `${ownership.browserSession}: stale daemon-backed session requires manual cleanup`,
      );
      continue;
    }
    try {
      await forgetOwnership(ownership);
      const remaining = await readOwnershipRecords(ownership.browserSession);
      if (remaining.length === 0) {
        await terminateRecordedBrowser(ownership, cwd);
      }
    } catch (error) {
      failures.push(
        `${ownership.browserSession}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failures;
}

async function releaseBrowserSession(
  session: string,
  cwd: string,
): Promise<boolean> {
  if (!ownedBrowserSessions.has(session)) return false;
  await withBrowserLock(session, async () => {
    const ownership = ownedBrowserSessions.get(session);
    if (!ownership) return;
    const managed = managedBrowsers.get(session);
    await forgetBrowserSession(session);
    const remaining = await readOwnershipRecords(session);
    if (remaining.length > 0) {
      managedBrowsers.delete(session);
      return;
    }
    if (managed?.process) {
      await cleanupManagedBrowser(session);
    } else if (ownership.userDataDir) {
      await terminateRecordedBrowser(ownership, cwd);
      managedBrowsers.delete(session);
    } else {
      const result = await closeUnmanagedBrowserSession(session, cwd);
      if (result.error || result.code !== 0) {
        throw new Error(result.error || result.stderr || `exit ${result.code}`);
      }
      managedBrowsers.delete(session);
    }
  });
  return true;
}

async function foreignLeases(
  session: string,
  ownerSessionId: string | undefined,
): Promise<BrowserOwnership[]> {
  return (await readOwnershipRecords(session)).filter(
    (record) => record.ownerSessionId !== ownerSessionId,
  );
}

async function closeUnmanagedBrowserSession(
  session: string,
  cwd: string,
): Promise<CommandResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(TIMEOUT_MS, 5_000));
  try {
    return await runCommand(buildArgs("close", { session }), cwd, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Close browser sessions opened by this extension instance.
 *
 * This deliberately does not use `agent-browser close --all`: the normal
 * agent-browser daemon may contain sessions belonging to other Pi processes.
 * Managed CDP browsers are killed directly, while daemon-backed sessions are
 * closed by their session name.
 */
export async function cleanupBrowserSessions(cwd = process.cwd()): Promise<string[]> {
  const sessions = [...ownedBrowserSessions.entries()];
  const failures: string[] = [];

  for (const [session] of sessions) {
    try {
      await releaseBrowserSession(session, cwd);
    } catch (error) {
      failures.push(`${session}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    // Also reap a managed browser created by a failed or non-session-scoped
    // path that was not recorded above.
    await cleanupAllManagedBrowsers();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  return failures;
}

async function browserFooterStatusForSession(
  browserSession: string,
  ownerSessionId: string,
): Promise<BrowserFooterStatus | undefined> {
  await reapStaleManagedRecords(browserSession);
  const records = await readOwnershipRecords(browserSession);
  const local = managedBrowsers.get(browserSession);
  if (records.length === 0 && local) {
    return {
      session: browserSession,
      state: (await cdpEndpointResponds(local.port)) ? "open" : "unreachable",
      ...(local.mode ? { mode: local.mode } : {}),
      current: true,
    };
  }
  if (records.length === 0) return undefined;

  const current = records.some((record) => record.ownerSessionId === ownerSessionId);
  const reachability = await Promise.all(
    records.map((record) =>
      record.port === undefined ? Promise.resolve(false) : cdpEndpointResponds(record.port),
    ),
  );
  const reachable = records.find((_, index) => reachability[index]);
  if (reachable) {
    return {
      session: browserSession,
      state: current ? "open" : "shared",
      ...(reachable.mode ? { mode: reachable.mode } : {}),
      current,
    };
  }

  const mode = records.find((record) => record.mode)?.mode;
  return {
    session: browserSession,
    state: records.some((record) => record.port !== undefined)
      ? "unreachable"
      : "unknown",
    ...(mode ? { mode } : {}),
    current,
  };
}

/**
 * Return the browser state relevant to the current Pi process.
 *
 * Explicit sessions owned by this process take priority. Otherwise the
 * default worktree session is checked so the footer can show a shared browser
 * owned by another agent. CDP reachability is always verified before calling
 * a browser open.
 */
export async function browserFooterStatus(
  defaultBrowserSession: string,
  ownerSessionId: string,
): Promise<BrowserFooterStatus | undefined> {
  const ownedSessions = [...ownedBrowserSessions.keys()];
  const candidates = [...new Set([...ownedSessions, defaultBrowserSession])];
  const statuses = await Promise.all(
    candidates.map((session) => browserFooterStatusForSession(session, ownerSessionId)),
  );
  const current = statuses.find((status) => status?.current);
  return current ?? statuses.find((status) => status !== undefined);
}

export function browserFooterText(
  status: BrowserFooterStatus | undefined,
): string | undefined {
  if (!status) return undefined;
  const mode = status.mode ? ` · ${status.mode}` : "";
  return `web ${status.state}${mode}`;
}

export function resolvedBrowser(): string | null {
  if (browserPath !== undefined) return browserPath;
  browserPath = resolveExecutable({
    envVar: "WEB_BROWSER_TOOL_BIN",
    names: "agent-browser",
  });
  return browserPath;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function stringArrayArg(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

type PathValidationError = {
  code: "path_traversal" | "unsafe_absolute_path";
  message: string;
  details: Record<string, unknown>;
};

function pathValidationFailure(error: PathValidationError): BrowserFailure {
  return {
    code: error.code,
    message: error.message,
    details: error.details,
  };
}

export function pathValidationResult(
  backend: string,
  command: string[],
  error: PathValidationError,
): BrowserCommandResult {
  return {
    backend,
    command,
    code: 1,
    stdout: "",
    stderr: "",
    error: error.message,
    errorCode: error.code,
    errorDetails: error.details,
  };
}

async function canonicalPath(path: string): Promise<string | undefined> {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      const canonical = await realpath(current);
      return resolve(canonical, ...suffix.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.push(basename(current));
      current = parent;
    }
  }
}

async function validateBrowserPath(
  kind: "upload" | "download",
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  const normalizedCwd = resolve(cwd);
  const canonicalCwd = await canonicalPath(normalizedCwd) ?? normalizedCwd;
  const wasAbsolute = isAbsolute(file);
  const absolute = wasAbsolute ? resolve(file) : resolve(normalizedCwd, file);
  const canonical = await canonicalPath(absolute);
  const safelyContained = canonical !== undefined &&
    (canonical === canonicalCwd || canonical.startsWith(`${canonicalCwd}${sep}`));
  if (safelyContained) return canonical;
  const code = wasAbsolute ? "unsafe_absolute_path" : "path_traversal";
  const message = code === "unsafe_absolute_path"
    ? kind === "upload"
      ? `upload file path is outside the session working directory: ${file}`
      : `download path is outside the session working directory: ${file}`
    : kind === "upload"
      ? `upload file path escapes the session working directory: ${file}`
      : `download path escapes the session working directory: ${file}`;
  return {
    code,
    message,
    details: {
      file,
      cwd: normalizedCwd,
      resolved: absolute,
      ...(canonical === undefined ? { reason: "path_could_not_be_resolved" } : {}),
      suggested_action: code === "unsafe_absolute_path"
        ? "Use a path relative to the session working directory or a reviewed absolute path within it."
        : "Provide a path relative to the session working directory.",
    },
  };
}

export function validateUploadPath(
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  return validateBrowserPath("upload", file, cwd);
}

export function validateDownloadPath(
  file: string,
  cwd: string,
): Promise<PathValidationError | string> {
  return validateBrowserPath("download", file, cwd);
}

export async function validateUploadFiles(
  files: string[],
  cwd: string,
): Promise<PathValidationError | undefined> {
  for (const file of files) {
    const validated = await validateUploadPath(file, cwd);
    if (typeof validated !== "string") return validated;
  }
  return undefined;
}

export function booleanArg(value: unknown): boolean {
  return value === true;
}

export function flattenArguments(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.args)) return value;
  const { args: nested, ...outer } = value;
  return { ...outer, ...nested };
}

function addCommonArgs(
  argv: string[],
  tool: BrowserToolName,
  args: Record<string, unknown>,
) {
  if (!isSessionScopedTool(tool)) return;
  const session = stringArg(args.session);
  if (session) argv.push("--session", session);
  if (Array.isArray(args.allowedDomains)) {
    const domains = args.allowedDomains.filter(
      (domain): domain is string =>
        typeof domain === "string" && domain.length > 0,
    );
    if (domains.length > 0) argv.push("--allowed-domains", domains.join(","));
  }
}

export function buildArgs(
  tool: BrowserToolName,
  args: Record<string, unknown>,
  cdpPort?: number,
): string[] {
  const argv = cdpPort ? ["--cdp", String(cdpPort), tool] : [tool];
  addCommonArgs(argv, tool, args);

  switch (tool) {
    case "open": {
      const url = stringArg(args.url);
      if (url) argv.push(url);
      if (booleanArg(args.headed)) argv.push("--headed");
      if (isRecord(args.headers))
        argv.push("--headers", JSON.stringify(args.headers));
      if (booleanArg(args.enableReactDevtools))
        argv.push("--enable", "react-devtools");
      if (Array.isArray(args.initScript)) {
        for (const script of args.initScript) {
          if (typeof script === "string" && script.length > 0)
            argv.push("--init-script", script);
        }
      }
      if (booleanArg(args.restore)) argv.push("--restore");
      break;
    }
    case "snapshot":
      if (args.interactive !== false) argv.push("-i");
      if (booleanArg(args.urls)) argv.push("--urls");
      if (booleanArg(args.compact)) argv.push("--compact");
      if (typeof args.depth === "number" && Number.isFinite(args.depth))
        argv.push("--depth", String(args.depth));
      {
        const selector = stringArg(args.selector);
        if (selector) argv.push("--selector", selector);
      }
      break;
    case "click": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      if (booleanArg(args.newTab)) argv.push("--new-tab");
      break;
    }
    case "fill": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      if (tool === "fill") argv.push(String(args.text ?? ""));
      break;
    }
    case "type": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      if (booleanArg(args.clear)) argv.push("--clear");
      if (typeof args.delay === "number" && Number.isFinite(args.delay))
        argv.push("--delay", String(args.delay));
      argv.push(String(args.text ?? ""));
      break;
    }
    case "press": {
      const key = stringArg(args.key);
      if (key) argv.push(key);
      break;
    }
    case "wait": {
      const timeout =
        typeof args.timeout === "number" && Number.isFinite(args.timeout)
          ? String(args.timeout)
          : undefined;
      const selector = stringArg(args.selector);
      if (selector) {
        argv.push(selector);
        const state = stringArg(args.state);
        if (state) argv.push("--state", state);
      } else if (typeof args.milliseconds === "number" && Number.isFinite(args.milliseconds)) {
        argv.push(String(args.milliseconds));
      } else if (stringArg(args.url)) {
        argv.push("--url", stringArg(args.url)!);
      } else if (stringArg(args.load)) {
        argv.push("--load", stringArg(args.load)!);
      } else if (stringArg(args.function)) {
        argv.push("--fn", stringArg(args.function)!);
      } else if (stringArg(args.text)) {
        argv.push("--text", stringArg(args.text)!);
      } else if (booleanArg(args.download) || args.downloadPath !== undefined) {
        argv.push("--download");
        const downloadPath = stringArg(args.downloadPath);
        if (downloadPath) argv.push(downloadPath);
      }
      if (timeout) argv.push("--timeout", timeout);
      break;
    }
    case "scroll": {
      const direction = stringArg(args.direction);
      const amount =
        typeof args.amount === "number" && Number.isFinite(args.amount)
          ? String(args.amount)
          : undefined;
      if (direction) argv.push(direction);
      else if (amount) argv.push("down");
      if (amount) argv.push(amount);
      const selector = stringArg(args.selector);
      if (selector) argv.push("--selector", selector);
      break;
    }
    case "back":
    case "forward":
    case "reload":
      break;
    case "read": {
      const url = stringArg(args.url);
      if (url) argv.push(url);
      if (booleanArg(args.raw)) argv.push("--raw");
      if (booleanArg(args.requireMd)) argv.push("--require-md");
      const llms = stringArg(args.llms);
      if (llms) argv.push("--llms", llms);
      if (booleanArg(args.outline)) argv.push("--outline");
      const filter = stringArg(args.filter);
      if (filter) argv.push("--filter", filter);
      if (typeof args.timeout === "number" && Number.isFinite(args.timeout))
        argv.push("--timeout", String(args.timeout));
      break;
    }
    case "screenshot": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      const requestedPath = stringArg(args.path);
      const screenshotDir = stringArg(args.screenshotDir);
      const screenshotFormat = stringArg(args.screenshotFormat);
      const screenshotPath =
        requestedPath ??
        (screenshotDir
          ? undefined
          : join(
              tmpdir(),
              `web-browser-${randomUUID()}.${screenshotFormat === "jpeg" ? "jpeg" : "png"}`,
            ));
      if (screenshotPath) argv.push(screenshotPath);
      if (booleanArg(args.full)) argv.push("--full");
      if (booleanArg(args.annotate)) argv.push("--annotate");
      if (screenshotDir) argv.push("--screenshot-dir", screenshotDir);
      if (
        typeof args.screenshotQuality === "number" &&
        Number.isFinite(args.screenshotQuality)
      )
        argv.push("--screenshot-quality", String(args.screenshotQuality));
      if (screenshotFormat) argv.push("--screenshot-format", screenshotFormat);
      break;
    }
    case "get": {
      const what = stringArg(args.what);
      if (what) argv.push(what);
      if (what === "attr") {
        const selector = stringArg(args.selector);
        const name = stringArg(args.name);
        if (selector) argv.push(selector);
        if (name) argv.push(name);
      } else if (what !== "title" && what !== "url" && what !== "cdp-url") {
        const selector = stringArg(args.selector);
        if (selector) argv.push(selector);
      }
      break;
    }
    case "state": {
      const operation = stringArg(args.operation);
      if (operation) argv.push(operation);
      const path = stringArg(args.path);
      if (path && (operation === "save" || operation === "load"))
        argv.push(path);
      break;
    }
    case "eval": {
      const expression = stringArg(args.expression);
      if (expression) argv.push(expression);
      break;
    }
    case "hover": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      break;
    }
    case "dblclick": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      break;
    }
    case "check": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      break;
    }
    case "uncheck": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      break;
    }
    case "select": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      if (Array.isArray(args.values)) {
        for (const value of args.values) {
          if (typeof value === "string" && value.length > 0) argv.push(value);
        }
      }
      break;
    }
    case "upload": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      if (Array.isArray(args.files)) {
        for (const file of args.files) {
          if (typeof file === "string" && file.length > 0) argv.push(file);
        }
      }
      break;
    }
    case "download": {
      const selector = stringArg(args.selector);
      if (selector) argv.push(selector);
      const path = stringArg(args.path);
      if (path) argv.push(path);
      break;
    }
    case "close":
      if (booleanArg(args.all)) argv.push("--all");
      break;
    case "doctor":
      // JSON is the stable machine-readable form for this diagnostic tool.
      argv.push("--json");
      if (booleanArg(args.offline)) argv.push("--offline");
      if (booleanArg(args.quick)) argv.push("--quick");
      const webgpu = booleanArg(args.webgpu) || booleanArg(args.headed);
      if (webgpu) argv.push("--webgpu");
      if (booleanArg(args.headed)) argv.push("--headed");
      if (booleanArg(args.debug)) argv.push("--debug");
      // This is intentionally opt-in. A model must provide fix: true.
      if (booleanArg(args.fix)) argv.push("--fix");
      break;
  }
  return argv;
}

export type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
};

export function runCommand(
  argv: string[],
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<CommandResult> {
  const binary = resolvedBrowser();
  if (!binary)
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      error: INSTALL_HINT,
    });

  return runChildProcess(binary, argv, {
    cwd,
    env: browserEnvironment(),
    signal,
    timeoutMs: TIMEOUT_MS,
    maxStdoutChars: MAX_OUTPUT_CHARS * 2,
    maxStderrChars: 32_000,
  }).then((result) => {
    const error = result.timedOut
      ? `timeout ${TIMEOUT_MS}ms`
      : result.outputTruncated
        ? `output exceeded ${MAX_OUTPUT_CHARS} characters`
        : result.error;
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(error ? { error } : {}),
    };
  });
}

export const agentBrowserCapabilities: BrowserCapabilities = {
  backend: "agent-browser",
  lifecycle: "process",
  tools: Object.fromEntries(
    TOOL_NAMES.map((tool) => [tool, "full"]),
  ) as BrowserCapabilities["tools"],
};

/**
 * The default backend translates the shared command protocol to agent-browser
 * CLI arguments. Other browser engines can implement BrowserBackend without
 * changing the web_browser_* tool schemas.
 */
export const agentBrowserBackend: BrowserBackend = {
  name: "agent-browser",
  capabilities: agentBrowserCapabilities,
  async execute(
    request: BrowserCommand,
    context: BrowserCommandContext,
  ) {
    const session = stringArg(request.args.session);
    const fixedCdp = usesFixedCdpMode() && isSessionScopedTool(request.tool);
    let managed: ManagedBrowser | undefined;
    try {
      if (request.tool === "open" && session) {
        const requestedMode: BrowserMode = booleanArg(request.args.headed)
          ? "headed"
          : "headless";
        const conflict = await requestedModeConflict(session, requestedMode);
        if (conflict) throw conflict;
      }

      if (request.tool === "close") {
        const command = buildArgs(request.tool, request.args);
        if (booleanArg(request.args.all)) {
          const currentOwner = context.sessionId;
          const records = await readOwnershipRecords();
          const otherLeases = records.filter(
            (record) => record.ownerSessionId !== currentOwner,
          );
          if (otherLeases.length > 0)
            throw browserInUse("all", otherLeases.length);
          for (const ownedSession of [...ownedBrowserSessions.keys()])
            await releaseBrowserSession(ownedSession, context.cwd);
          for (const record of records.filter(
            (candidate) => candidate.ownerSessionId === currentOwner,
          )) {
            if (ownedBrowserSessions.has(record.browserSession)) continue;
            await withBrowserLock(record.browserSession, async () => {
              const currentRecords = await readOwnershipRecords(record.browserSession);
              const ownedRecords = currentRecords.filter(
                (candidate) => candidate.ownerSessionId === currentOwner,
              );
              if (ownedRecords.length === 0) return;
              for (const ownedRecord of ownedRecords)
                await forgetOwnership(ownedRecord);
              if ((await readOwnershipRecords(record.browserSession)).length === 0)
                await terminateRecordedBrowser(ownedRecords[0], context.cwd);
            });
          }
          await cleanupAllManagedBrowsers();
          return {
            backend: "agent-browser",
            command,
            code: 0,
            stdout: "✓ Browser leases released\n",
            stderr: "",
          };
        }
        if (!session) {
          return {
            backend: "agent-browser",
            command,
            code: 0,
            stdout: "✓ No browser session selected\n",
            stderr: "",
          };
        }
        await reapStaleManagedRecords(session);
        if (!ownedBrowserSessions.has(session)) {
          const otherLeases = await readOwnershipRecords(session);
          if (otherLeases.length > 0)
            throw browserInUse(session, otherLeases.length);
          return {
            backend: "agent-browser",
            command,
            code: 0,
            stdout: "✓ No owned browser lease\n",
            stderr: "",
          };
        }
        await releaseBrowserSession(session, context.cwd);
        return {
          backend: "agent-browser",
          command,
          code: 0,
          stdout: "✓ Browser lease released\n",
          stderr: "",
        };
      }

      if (fixedCdp && session) {
        managed = await ensureManagedBrowser(
          session,
          request.tool === "open"
            ? booleanArg(request.args.headed)
              ? "headed"
              : "headless"
            : undefined,
          context.sessionId,
        );
      }

      if (request.tool === "upload") {
        const files = stringArrayArg(request.args.files);
        const validationError = await validateUploadFiles(files, context.cwd);
        if (validationError)
          throw new BrowserCommandFailure(pathValidationFailure(validationError));
      }

      if (request.tool === "download") {
        const path = stringArg(request.args.path);
        if (path) {
          const validated = await validateDownloadPath(path, context.cwd);
          if (typeof validated !== "string")
            throw new BrowserCommandFailure(pathValidationFailure(validated));
        }
      }

      const command = buildArgs(request.tool, request.args, managed?.port);
      const result = await runCommand(command, context.cwd, context.signal);
      if (!managed && request.tool === "open" && session && result.code === 0) {
        await rememberBrowserSession(
          session,
          context.sessionId,
          undefined,
          booleanArg(request.args.headed) ? "headed" : "headless",
        );
      }
      return {
        backend: "agent-browser",
        command,
        ...result,
      };
    } catch (error) {
      const failure = error instanceof BrowserCommandFailure
        ? error.failure
        : undefined;
      const message = failure?.message || (error instanceof Error ? error.message : String(error));
      return {
        backend: "agent-browser",
        command: buildArgs(request.tool, request.args, managed?.port),
        code: null,
        stdout: "",
        stderr: "",
        error: message,
        ...(failure
          ? { errorCode: failure.code, errorDetails: failure.details }
          : {}),
      };
    }
  },
};
