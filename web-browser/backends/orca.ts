import { isAbsolute, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveExecutable } from "../../lib/resolve-bin.ts";
import { runChildProcess } from "../runtime/process-runner.ts";
import { isSessionScopedTool, type BrowserToolName } from "../tools/catalog.ts";
import type {
  BrowserBackend,
  BrowserCommand,
  BrowserCommandContext,
  BrowserCommandResult,
  BrowserCapabilities,
} from "../core/protocol.ts";
import {
  booleanArg,
  isRecord,
  stringArg,
  strictStringArrayArg,
} from "../core/args.ts";
import { MAX_IMAGE_BYTES, MAX_OUTPUT_CHARS } from "../core/limits.ts";
import { TIMEOUT_MS } from "../runtime/policy.ts";
import {
  browserStateDirectory,
  type BrowserFooterStatus,
} from "../lifecycle/state.ts";
import {
  pathValidationResult,
  validateDownloadPath,
  validateUploadFiles,
} from "../runtime/browser-paths.ts";

export type OrcaTarget = {
  worktree: string;
  page?: string;
  profile?: string;
};

type OrcaTabOwnership = {
  browserSession: string;
  ownerSessionId: string;
  ownerPid: number;
  worktree: string;
  page: string;
  profile?: string;
};

const ownedOrcaTabs = new Map<string, OrcaTabOwnership>();

function orcaOwnershipDirectory(): string {
  return join(browserStateDirectory(), "orca-ownership");
}

function ownershipKey(ownerSessionId: string, browserSession: string): string {
  return createHash("sha256")
    .update(`${ownerSessionId}\u0000${browserSession}`)
    .digest("hex")
    .slice(0, 20);
}

function ownershipPath(ownership: OrcaTabOwnership): string {
  return join(orcaOwnershipDirectory(), `${ownershipKey(ownership.ownerSessionId, ownership.browserSession)}.json`);
}

async function persistOrcaTab(ownership: OrcaTabOwnership): Promise<void> {
  await mkdir(orcaOwnershipDirectory(), { recursive: true });
  await writeFile(ownershipPath(ownership), `${JSON.stringify(ownership)}\n`, { mode: 0o600 });
}

async function forgetOrcaTab(ownership: OrcaTabOwnership): Promise<void> {
  ownedOrcaTabs.delete(ownership.browserSession);
  await rm(ownershipPath(ownership), { force: true });
}

async function loadOwnedOrcaTab(
  browserSession: string,
  ownerSessionId: string | undefined,
): Promise<OrcaTabOwnership | undefined> {
  const local = ownedOrcaTabs.get(browserSession);
  if (local && (!ownerSessionId || local.ownerSessionId === ownerSessionId)) return local;
  if (!ownerSessionId) return undefined;
  try {
    const entries = await readdir(orcaOwnershipDirectory());
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const value = JSON.parse(await readFile(join(orcaOwnershipDirectory(), entry), "utf8")) as Partial<OrcaTabOwnership>;
      if (
        value.browserSession === browserSession &&
        value.ownerSessionId === ownerSessionId &&
        typeof value.page === "string" &&
        typeof value.worktree === "string"
      ) {
        const ownership = value as OrcaTabOwnership;
        ownedOrcaTabs.set(browserSession, ownership);
        return ownership;
      }
    }
  } catch {
    // The runtime or ownership directory may not exist yet.
  }
  return undefined;
}

async function readOwnedOrcaTabs(ownerSessionId: string): Promise<OrcaTabOwnership[]> {
  let entries: string[];
  try {
    entries = await readdir(orcaOwnershipDirectory());
  } catch {
    return [];
  }
  const tabs: OrcaTabOwnership[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    try {
      const value = JSON.parse(await readFile(join(orcaOwnershipDirectory(), entry), "utf8")) as Partial<OrcaTabOwnership>;
      if (
        value.ownerSessionId === ownerSessionId &&
        typeof value.browserSession === "string" &&
        typeof value.ownerPid === "number" &&
        typeof value.worktree === "string" &&
        typeof value.page === "string"
      ) {
        tabs.push(value as OrcaTabOwnership);
      }
    } catch {
      // Ignore incomplete ownership records left by an interrupted write.
    }
  }
  return tabs;
}

function targetWithPage(target: OrcaTarget, page: string): OrcaTarget {
  return { ...target, page };
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type OrcaResponse = {
  ok: boolean;
  output?: string;
  error?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
};

const ORCA_INSTALL_HINT =
  "Install Orca IDE or set WEB_BROWSER_TOOL_ORCA_BIN to the orca-ide CLI executable";
let orcaPath: string | null | undefined;
let orcaPathOverride: string | undefined;

export function resolveOrca(): string | null {
  const override = process.env.WEB_BROWSER_TOOL_ORCA_BIN?.trim();
  if (orcaPath !== undefined && orcaPathOverride === override) return orcaPath;
  orcaPathOverride = override;
  if (override) {
    orcaPath = resolveExecutable({
      envVar: "WEB_BROWSER_TOOL_ORCA_BIN",
      names: "orca-ide",
      candidates: [override],
    });
    return orcaPath;
  }
  orcaPath = resolveExecutable({
    names: "orca-ide",
    candidates: ["/opt/Orca/resources/bin/orca-ide", "/opt/Orca/orca-ide"],
  });
  return orcaPath;
}

export function resolveOrcaTarget(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): OrcaTarget {
  const worktreeId = env.ORCA_WORKTREE_ID?.trim();
  const workspaceId = env.ORCA_WORKSPACE_ID?.trim();
  const worktree = worktreeId
    ? `id:${worktreeId}`
    : workspaceId
      ? `id:${workspaceId}`
      : `path:${resolve(cwd)}`;
  const page = env.WEB_BROWSER_TOOL_ORCA_PAGE?.trim() || undefined;
  const profile = env.WEB_BROWSER_TOOL_ORCA_PROFILE?.trim() || undefined;
  return {
    worktree,
    ...(page ? { page } : {}),
    ...(profile ? { profile } : {}),
  };
}

function addTarget(argv: string[], target: OrcaTarget): void {
  argv.push("--worktree", target.worktree);
  if (target.page) argv.push("--page", target.page);
}

function addTimeout(argv: string[], args: Record<string, unknown>): void {
  if (typeof args.timeout === "number" && Number.isFinite(args.timeout))
    argv.push("--timeout", String(args.timeout));
}

function addSelectorWait(argv: string[], args: Record<string, unknown>): void {
  const selector = stringArg(args.selector);
  if (selector) {
    argv.push("--selector", selector);
    const state = stringArg(args.state);
    if (state) argv.push("--state", state);
    return;
  }
  const text = stringArg(args.text);
  if (text) argv.push("--text", text);
  else if (stringArg(args.url)) argv.push("--url", stringArg(args.url)!);
  else if (stringArg(args.load)) argv.push("--load", stringArg(args.load)!);
  else if (stringArg(args.function)) argv.push("--fn", stringArg(args.function)!);
}

export function buildOrcaArgs(
  tool: BrowserToolName,
  args: Record<string, unknown>,
  target: OrcaTarget,
): string[] {
  const argv: string[] = [];
  switch (tool) {
    case "open":
      argv.push("goto", "--url", stringArg(args.url) ?? "about:blank");
      break;
    case "snapshot":
      argv.push("snapshot");
      break;
    case "click":
      argv.push("click", "--element", stringArg(args.selector) ?? "");
      break;
    case "fill":
      argv.push(
        "fill",
        "--element",
        stringArg(args.selector) ?? "",
        "--value",
        String(args.text ?? ""),
      );
      break;
    case "type":
      argv.push("type", "--input", String(args.text ?? ""));
      break;
    case "press":
      argv.push("keypress", "--key", stringArg(args.key) ?? "");
      break;
    case "wait":
      argv.push("wait");
      if (typeof args.milliseconds === "number" && Number.isFinite(args.milliseconds)) {
        argv.push("--timeout", String(args.milliseconds));
      } else {
        addSelectorWait(argv, args);
        addTimeout(argv, args);
      }
      break;
    case "scroll": {
      const direction = stringArg(args.direction) ?? "down";
      if (direction !== "up" && direction !== "down") {
        return unsupportedOrcaTool(tool, "horizontal scrolling").command;
      }
      argv.push("scroll", "--direction", direction);
      if (typeof args.amount === "number" && Number.isFinite(args.amount))
        argv.push("--amount", String(args.amount));
      break;
    }
    case "back":
    case "forward":
    case "reload":
      argv.push(tool);
      break;
    case "screenshot":
      argv.push(booleanArg(args.full) ? "full-screenshot" : "screenshot");
      if (stringArg(args.screenshotFormat)) argv.push("--format", stringArg(args.screenshotFormat)!);
      break;
    case "get": {
      const what = stringArg(args.what);
      if (!what || ["attr", "styles"].includes(what))
        return unsupportedOrcaTool(tool, `get ${what ?? "unknown"}`).command;
      argv.push("get", "--what", what);
      const selector = stringArg(args.selector);
      if (selector) argv.push("--element", selector);
      const name = stringArg(args.name);
      if (what === "attr" && name) argv.push("--name", name);
      break;
    }
    case "close":
      argv.push("tab", "close");
      break;
    case "eval": {
      const expression = stringArg(args.expression);
      if (!expression) return unsupportedOrcaTool(tool, "a JavaScript expression").command;
      argv.push("eval", "--expression", expression);
      break;
    }
    case "hover":
    case "dblclick":
    case "check":
    case "uncheck": {
      const selector = stringArg(args.selector);
      if (!selector) return unsupportedOrcaTool(tool, "an element selector").command;
      argv.push(tool, "--element", selector);
      break;
    }
    case "select": {
      const selector = stringArg(args.selector);
      const selectValues = strictStringArrayArg(args.values);
      if (!selector) return unsupportedOrcaTool(tool, "an element selector").command;
      if (!selectValues || selectValues.length !== 1)
        return unsupportedOrcaTool(tool, "exactly one select value").command;
      argv.push("select", "--element", selector, "--value", selectValues[0]);
      break;
    }
    case "upload": {
      const selector = stringArg(args.selector);
      const files = strictStringArrayArg(args.files);
      if (!selector) return unsupportedOrcaTool(tool, "an element selector").command;
      if (!files || files.some((file) => file.includes(",")))
        return unsupportedOrcaTool(tool, "valid upload file paths").command;
      argv.push("upload", "--element", selector, "--files", files.join(","));
      break;
    }
    case "download": {
      const selector = stringArg(args.selector);
      const path = stringArg(args.path);
      if (!selector) return unsupportedOrcaTool(tool, "an element selector").command;
      if (!path) return unsupportedOrcaTool(tool, "a destination path").command;
      argv.push("download", "--selector", selector, "--path", path);
      break;
    }
    case "read":
      return unsupportedOrcaTool(tool, "rendered text extraction").command;
    case "state":
      return unsupportedOrcaTool(tool, "atomic browser state save/load").command;
    case "doctor":
      argv.push("status");
      break;
  }
  if (isSessionScopedTool(tool)) addTarget(argv, target);
  argv.push("--json");
  return argv;
}

function findPageId(value: unknown): string | undefined {
  if (isRecord(value)) {
    for (const key of ["browserPageId", "pageId", "page", "id"]) {
      if (typeof value[key] === "string" && value[key].trim()) return value[key].trim();
    }
    for (const nested of Object.values(value)) {
      const page = findPageId(nested);
      if (page) return page;
    }
  } else if (Array.isArray(value)) {
    for (const nested of value) {
      const page = findPageId(nested);
      if (page) return page;
    }
  }
  return undefined;
}

function pageIdFromResult(result: OrcaResponse): string | undefined {
  if (!result.output) return undefined;
  try {
    return findPageId(JSON.parse(result.output));
  } catch {
    return undefined;
  }
}

export function unsupportedOrcaTool(
  tool: BrowserToolName,
  capability: string,
): BrowserCommandResult {
  return {
    backend: "orca",
    command: ["unsupported", tool],
    code: 1,
    stdout: "",
    stderr: "",
    error: `Orca does not provide ${capability} through the stable CLI`,
    errorCode: "unsupported",
    errorDetails: { backend: "orca", tool, capability },
  };
}

function stringifyOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value);
}

export function parseOrcaResponse(stdout: string): OrcaResponse {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return { ok: true, output: stdout };
  }
  if (!isRecord(value)) return { ok: true, output: stdout };
  const error = isRecord(value.error) ? value.error : undefined;
  const rawError = value.error;
  const errorMessage = error && typeof error.message === "string"
    ? error.message
    : typeof rawError === "string" ? rawError : undefined;
  const errorCode = error && typeof error.code === "string" ? error.code : undefined;
  const ok = value.ok !== false && rawError === undefined;
  const outputValue = value.result ?? value.output ?? value.data;
  return {
    ok,
    ...(outputValue === undefined ? {} : { output: stringifyOutput(outputValue) }),
    ...(errorMessage ? { error: errorMessage } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(error ? { errorDetails: error } : {}),
  };
}

export type OrcaProcessResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
};

export function runOrca(
  argv: string[],
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<OrcaProcessResult> {
  const binary = resolveOrca();
  if (!binary) return Promise.resolve({ code: null, stdout: "", stderr: "", error: ORCA_INSTALL_HINT });
  return runChildProcess(binary, argv, {
    cwd,
    env: process.env,
    signal,
    timeoutMs: TIMEOUT_MS,
    maxStdoutChars: MAX_OUTPUT_CHARS * 2,
    maxStderrChars: 32_000,
  }).then((result) => {
    if (result.timedOut) {
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        error: `timeout ${TIMEOUT_MS}ms`,
        errorCode: "timeout",
        errorDetails: { backend: "orca" },
      };
    }
    if (result.outputTruncated) {
      return {
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        error: `output exceeded ${MAX_OUTPUT_CHARS} characters`,
        errorCode: "output_limit",
        errorDetails: { backend: "orca", limit: MAX_OUTPUT_CHARS },
      };
    }
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.error ? { error: result.error } : {}),
    };
  });
}

function commandResult(command: string[], result: OrcaProcessResult): BrowserCommandResult {
  const parsed = result.stdout.trim() ? parseOrcaResponse(result.stdout) : { ok: false };
  const emptyOutput = result.code === 0 && !result.stdout.trim() && !result.error;
  const error = result.error ?? (emptyOutput ? "Orca returned no output" : undefined);
  const errorCode = result.errorCode ?? (emptyOutput ? "empty_output" : undefined);
  const failed = error !== undefined || result.code !== 0 || !parsed.ok;
  return {
    backend: "orca",
    command,
    code: failed && result.code === 0 ? 1 : result.code,
    stdout: parsed.output ?? result.stdout,
    stderr: result.stderr,
    ...(error ? { error } : {}),
    ...(parsed.error ? { error: parsed.error } : {}),
    ...(parsed.errorCode ? { errorCode: parsed.errorCode } : { ...(errorCode ? { errorCode } : {}) }),
    ...(parsed.errorDetails ? { errorDetails: parsed.errorDetails } : { ...(result.errorDetails ? { errorDetails: result.errorDetails } : {}) }),
  };
}

async function executeOrcaCommand(
  request: BrowserCommand,
  context: BrowserCommandContext,
  target: OrcaTarget,
): Promise<BrowserCommandResult> {
  const command = buildOrcaArgs(request.tool, request.args, target);
  if (command[0] === "unsupported")
    return unsupportedOrcaTool(request.tool, "the requested operation");
  const result = await runOrca(command, context.cwd, context.signal);
  return commandResult(command, result);
}

async function executeRawOrcaCommand(
  command: string[],
  context: BrowserCommandContext,
  target: OrcaTarget,
): Promise<BrowserCommandResult> {
  const args = [...command];
  addTarget(args, target);
  args.push("--json");
  const result = await runOrca(args, context.cwd, context.signal);
  return commandResult(args, result);
}

async function createOwnedOrcaTab(
  request: BrowserCommand,
  context: BrowserCommandContext,
  target: OrcaTarget,
  browserSession: string,
): Promise<BrowserCommandResult> {
  const command = ["tab", "create", "--url", stringArg(request.args.url) ?? "about:blank"];
  if (target.profile) command.push("--profile", target.profile);
  addTarget(command, { ...target, page: undefined });
  command.push("--json");
  const result = await runOrca(command, context.cwd, context.signal);
  const parsed = result.stdout ? parseOrcaResponse(result.stdout) : { ok: false };
  const page = pageIdFromResult(parsed);
  if (result.error || result.code !== 0 || !parsed.ok || !page) {
    return {
      backend: "orca",
      command,
      code: result.code ?? 1,
      stdout: parsed.output ?? result.stdout,
      stderr: result.stderr,
      error: result.error ?? parsed.error ?? "Orca did not return a browser page ID for the new tab",
      errorCode: parsed.errorCode ?? "target_unavailable",
      errorDetails: parsed.errorDetails ?? {
        suggested_action: "Start the Orca runtime and retry web_browser_open.",
      },
    };
  }
  const ownership: OrcaTabOwnership = {
    browserSession,
    ownerSessionId: context.sessionId ?? `pid-${process.pid}`,
    ownerPid: process.pid,
    worktree: target.worktree,
    page,
    ...(target.profile ? { profile: target.profile } : {}),
  };
  ownedOrcaTabs.set(browserSession, ownership);
  try {
    await persistOrcaTab(ownership);
  } catch (error) {
    ownedOrcaTabs.delete(browserSession);
    return {
      backend: "orca",
      command,
      code: 1,
      stdout: parsed.output ?? result.stdout,
      stderr: result.stderr,
      error: `Could not persist Orca tab ownership: ${error instanceof Error ? error.message : String(error)}`,
      errorCode: "io_error",
      errorDetails: { backend: "orca", operation: "persist_tab_ownership" },
    };
  }
  return { backend: "orca", command, code: 0, stdout: parsed.output ?? result.stdout, stderr: result.stderr };
}

function snapshotText(stdout: string): string | undefined {
  try {
    const value = JSON.parse(stdout);
    return isRecord(value) && typeof value.snapshot === "string" ? value.snapshot : undefined;
  } catch {
    return undefined;
  }
}

function findImageData(value: unknown): string | undefined {
  if (typeof value === "string" && (value.startsWith("data:image/") || value.length > 1000)) return value;
  if (Array.isArray(value)) {
    for (const nested of value) {
      const image = findImageData(nested);
      if (image) return image;
    }
  } else if (isRecord(value)) {
    for (const [key, nested] of Object.entries(value)) {
      if (["image", "data", "base64", "imageData"].includes(key)) {
        const image = findImageData(nested);
        if (image) return image;
      }
    }
  }
  return undefined;
}

async function normalizeOrcaScreenshot(
  result: BrowserCommandResult,
  args: Record<string, unknown>,
  cwd: string,
): Promise<BrowserCommandResult> {
  if (result.error || result.code !== 0) return result;
  let payload: unknown;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    return result;
  }
  const encoded = findImageData(payload);
  if (!encoded) return result;
  const base64 = encoded.startsWith("data:") ? encoded.slice(encoded.indexOf(",") + 1) : encoded;
  const normalizedBase64 = base64.replace(/\s/g, "");
  if (
    normalizedBase64.length === 0 ||
    normalizedBase64.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalizedBase64)
  ) {
    return {
      ...result,
      code: 1,
      error: "Orca returned invalid screenshot image data",
      errorCode: "result_normalization",
    };
  }
  const image = Buffer.from(normalizedBase64, "base64");
  if (image.byteLength === 0) {
    return {
      ...result,
      code: 1,
      error: "Orca returned an empty screenshot image",
      errorCode: "result_normalization",
    };
  }
  if (image.byteLength > MAX_IMAGE_BYTES) {
    return {
      ...result,
      code: 1,
      error: `Orca screenshot exceeded ${MAX_IMAGE_BYTES} bytes`,
      errorCode: "output_limit",
    };
  }
  const requested = stringArg(args.path);
  const path = requested
    ? (isAbsolute(requested) ? requested : resolve(cwd, requested))
    : join(tmpdir(), `web-browser-orca-${randomUUID()}.${stringArg(args.screenshotFormat) === "jpeg" ? "jpeg" : "png"}`);
  try {
    await writeFile(path, image);
  } catch (error) {
    return {
      ...result,
      code: 1,
      error: `Could not write Orca screenshot: ${error instanceof Error ? error.message : String(error)}`,
      errorCode: "io_error",
      errorDetails: { backend: "orca", operation: "write_screenshot", path },
    };
  }
  return { ...result, stdout: JSON.stringify({ path }) };
}

async function executeOrcaRequest(
  request: BrowserCommand,
  context: BrowserCommandContext,
  target: OrcaTarget,
): Promise<BrowserCommandResult> {
  const result = await executeOrcaCommand(request, context, target);
  return request.tool === "screenshot"
    ? normalizeOrcaScreenshot(result, request.args, context.cwd)
    : result;
}

export const orcaCapabilities: BrowserCapabilities = {
  backend: "orca",
  lifecycle: "tab",
  tools: {
    open: "partial",
    snapshot: "partial",
    click: "partial",
    fill: "full",
    type: "partial",
    press: "full",
    wait: "partial",
    scroll: "partial",
    back: "full",
    forward: "full",
    reload: "full",
    read: "unsupported",
    screenshot: "partial",
    get: "partial",
    eval: "full",
    hover: "full",
    select: "partial",
    check: "full",
    uncheck: "full",
    dblclick: "full",
    upload: "partial",
    download: "partial",
    state: "unsupported",
    close: "partial",
    doctor: "partial",
  },
};

const orcaBrowserBackendImplementation: BrowserBackend = {
  name: "orca",
  capabilities: orcaCapabilities,
  async execute(request: BrowserCommand, context: BrowserCommandContext): Promise<BrowserCommandResult> {
    const target = resolveOrcaTarget(context.cwd);
    const browserSession = stringArg(request.args.session);
    const allowedDomains = request.args.allowedDomains;
    if (Array.isArray(allowedDomains) && allowedDomains.length > 0)
      return unsupportedOrcaTool(request.tool, "allowed-domain filtering");
    if (request.tool === "read" || request.tool === "state")
      return unsupportedOrcaTool(request.tool, request.tool === "read" ? "rendered text extraction" : "atomic browser state save/load");
    if (request.tool === "click" && booleanArg(request.args.newTab))
      return unsupportedOrcaTool(request.tool, "opening a new tab from a click");
    if (request.tool === "type" && typeof request.args.delay === "number")
      return unsupportedOrcaTool(request.tool, "delayed typing");
    if (request.tool === "open" && request.args.headed === false)
      return unsupportedOrcaTool(request.tool, "headless Orca browser tabs");
    if (request.tool === "snapshot" && (
      request.args.interactive === false ||
      request.args.urls === true ||
      request.args.compact === true ||
      typeof request.args.depth === "number" ||
      stringArg(request.args.selector)
    ))
      return unsupportedOrcaTool(request.tool, "snapshot filtering or formatting options");
    if (request.tool === "wait" && (
      request.args.download === true ||
      stringArg(request.args.downloadPath) ||
      stringArg(request.args.state) === "detached"
    ))
      return unsupportedOrcaTool(request.tool, "download waiting or detached-state waiting");
    if (request.tool === "scroll" && stringArg(request.args.selector))
      return unsupportedOrcaTool(request.tool, "selector-scoped scrolling");
    if (request.tool === "doctor" && (
      request.args.offline === true ||
      request.args.quick === true ||
      request.args.webgpu === true ||
      request.args.headed === true ||
      request.args.debug === true ||
      request.args.fix === true
    ))
      return unsupportedOrcaTool(request.tool, "agent-browser diagnostic options");
    if (request.tool === "get") {
      const what = stringArg(request.args.what);
      if (!what || ["attr", "styles"].includes(what))
        return unsupportedOrcaTool(request.tool, `get ${what ?? "unknown"}`);
      if (["html", "value", "count", "box"].includes(what) && !stringArg(request.args.selector))
        return unsupportedOrcaTool(request.tool, `unscoped ${what} extraction`);
      if (what === "text" && !stringArg(request.args.selector) && !browserSession)
        return unsupportedOrcaTool(request.tool, "unscoped text extraction without an owned browser tab");
    }
    if (request.tool === "open" && (
      isRecord(request.args.headers) ||
      Array.isArray(request.args.initScript) ||
      booleanArg(request.args.enableReactDevtools) ||
      booleanArg(request.args.restore) ||
      Array.isArray(request.args.allowedDomains)
    )) {
      return unsupportedOrcaTool(request.tool, "agent-browser-specific open options");
    }
    if (request.tool === "screenshot" && (
      stringArg(request.args.selector) ||
      booleanArg(request.args.annotate) ||
      stringArg(request.args.screenshotDir) ||
      typeof request.args.screenshotQuality === "number"
    )) {
      return unsupportedOrcaTool(request.tool, "cropping, annotations, or quality controls");
    }
    if (request.tool === "scroll") {
      const direction = stringArg(request.args.direction);
      if (direction && direction !== "up" && direction !== "down")
        return unsupportedOrcaTool(request.tool, "horizontal scrolling");
    }
    if (request.tool === "select") {
      const values = strictStringArrayArg(request.args.values);
      if (!values)
        return unsupportedOrcaTool(request.tool, "valid select values");
      if (values.length > 1)
        return unsupportedOrcaTool(request.tool, "multiple select values");
    }
    if (request.tool === "upload") {
      const files = strictStringArrayArg(request.args.files);
      if (!files)
        return unsupportedOrcaTool(request.tool, "valid upload file paths");
      for (const file of files) {
        if (file.includes(","))
          return {
            backend: "orca",
            command: ["upload", "--files", file],
            code: 1,
            stdout: "",
            stderr: "",
            error: `upload file path contains a comma and would be ambiguous in Orca's comma-joined --files argument: ${file}`,
            errorCode: "invalid_path",
            errorDetails: { backend: "orca", path: file, reason: "comma_in_path" },
          };
      }
      const validatedFiles = await validateUploadFiles(files, context.cwd);
      if (!Array.isArray(validatedFiles))
        return pathValidationResult("orca", ["upload", "--files", files.join(",")], validatedFiles);
      request = { ...request, args: { ...request.args, files: validatedFiles } };
    }
    if (request.tool === "download") {
      if (!stringArg(request.args.path))
        return unsupportedOrcaTool(request.tool, "a destination path");
      const downloadPath = stringArg(request.args.path)!;
      const validated = await validateDownloadPath(downloadPath, context.cwd);
      if (typeof validated !== "string")
        return pathValidationResult(
          "orca",
          ["download", "--selector", stringArg(request.args.selector) ?? "", "--path", downloadPath],
          validated,
        );
      request = { ...request, args: { ...request.args, path: validated } };
    }

    if (request.tool === "get" && stringArg(request.args.what) === "text" && !stringArg(request.args.selector) && browserSession) {
      const owned = await loadOwnedOrcaTab(browserSession, context.sessionId);
      if (!owned) return unsupportedOrcaTool(request.tool, "an owned browser tab (call open first)");
      const pageTarget = targetWithPage(target, owned.page);
      const snapshot = await executeRawOrcaCommand(["snapshot"], context, pageTarget);
      if (snapshot.error || snapshot.code !== 0) return snapshot;
      const text = snapshotText(snapshot.stdout);
      if (text === undefined) {
        return {
          ...snapshot,
          code: 1,
          error: "Orca returned no accessibility snapshot text",
          errorCode: "result_normalization",
        };
      }
      return {
        ...snapshot,
        command: ["get", "--what", "text", ...snapshot.command.slice(1)],
        stdout: JSON.stringify({ text, source: "accessibility-snapshot" }),
      };
    }

    if (request.tool === "type" && browserSession && stringArg(request.args.selector)) {
      const selector = stringArg(request.args.selector)!;
      const owned = await loadOwnedOrcaTab(browserSession, context.sessionId);
      if (!owned) return unsupportedOrcaTool(request.tool, "an owned browser tab (call open first)");
      const pageTarget = targetWithPage(target, owned.page);
      const typedText = String(request.args.text ?? "");
      let value = typedText;
      if (!booleanArg(request.args.clear)) {
        const current = await executeRawOrcaCommand(
          ["get", "--what", "value", "--element", selector],
          context,
          pageTarget,
        );
        if (current.error || current.code !== 0) return current;
        try {
          const payload = JSON.parse(current.stdout) as unknown;
          if (!isRecord(payload) || typeof payload.value !== "string") {
            return {
              ...current,
              code: 1,
              error: "Orca did not return a string value for the typed element",
              errorCode: "result_normalization",
            };
          }
          value = `${payload.value}${typedText}`;
        } catch {
          return {
            ...current,
            code: 1,
            error: "Orca returned invalid JSON for the typed element value",
            errorCode: "result_normalization",
          };
        }
      }
      const filled = await executeRawOrcaCommand(
        ["fill", "--element", selector, "--value", value],
        context,
        pageTarget,
      );
      if (filled.error || filled.code !== 0) return filled;
      return {
        ...filled,
        command: ["type", "--input", typedText, ...filled.command.slice(5)],
        stdout: JSON.stringify({ typed: true }),
      };
    }

    if (request.tool === "open" && browserSession) {
      const owned = await loadOwnedOrcaTab(browserSession, context.sessionId);
      if (!owned) return createOwnedOrcaTab(request, context, target, browserSession);
      return executeOrcaRequest(request, context, targetWithPage(target, owned.page));
    }

    if (request.tool === "close" && booleanArg(request.args.all)) {
      const ownerSessionId = context.sessionId ?? `pid-${process.pid}`;
      const ownedTabs = await readOwnedOrcaTabs(ownerSessionId);
      const failures: string[] = [];
      for (const owned of ownedTabs) {
        const result = await executeOrcaCommand(
          request,
          context,
          targetWithPage({ worktree: owned.worktree }, owned.page),
        );
        if (result.error || result.code !== 0) failures.push(result.error ?? result.stderr);
        else await forgetOrcaTab(owned);
      }
      return {
        backend: "orca",
        command: ["tab", "close", "--all"],
        code: failures.length > 0 ? 1 : 0,
        stdout: failures.length > 0 ? "" : "✓ Orca browser tabs closed\\n",
        stderr: failures.join("; "),
        ...(failures.length > 0 ? { error: failures.join("; ") } : {}),
      };
    }

    if (request.tool === "close" && browserSession) {
      const owned = await loadOwnedOrcaTab(browserSession, context.sessionId);
      if (!owned) {
        return {
          backend: "orca",
          command: ["tab", "close"],
          code: 0,
          stdout: "✓ No owned Orca browser tab\\n",
          stderr: "",
        };
      }
      const result = await executeOrcaRequest(request, context, targetWithPage(target, owned.page));
      if (!result.error && result.code === 0) await forgetOrcaTab(owned);
      return result;
    }

    if (browserSession) {
      const owned = await loadOwnedOrcaTab(browserSession, context.sessionId);
      if (owned) return executeOrcaRequest(request, context, targetWithPage(target, owned.page));
      if (!target.page && isSessionScopedTool(request.tool)) {
        return unsupportedOrcaTool(request.tool, "an owned browser tab (call open first)");
      }
    }
    return executeOrcaRequest(request, context, target);
  },
};

function orcaBackendFailure(request: BrowserCommand, error: unknown): BrowserCommandResult {
  return {
    backend: "orca",
    command: ["internal", request.tool],
    code: 1,
    stdout: "",
    stderr: "",
    error: `Orca backend failed: ${error instanceof Error ? error.message : String(error)}`,
    errorCode: "internal_error",
    errorDetails: { backend: "orca", tool: request.tool },
  };
}

export const orcaBrowserBackend: BrowserBackend = {
  ...orcaBrowserBackendImplementation,
  async execute(request, context) {
    try {
      return await orcaBrowserBackendImplementation.execute(request, context);
    } catch (error) {
      return orcaBackendFailure(request, error);
    }
  },
};

export async function cleanupOrcaTabs(): Promise<string[]> {
  const failures: string[] = [];
  for (const ownership of [...ownedOrcaTabs.values()]) {
    const result = await runOrca(
      ["tab", "close", "--worktree", ownership.worktree, "--page", ownership.page, "--json"],
      process.cwd(),
      undefined,
    );
    if (result.error || result.code !== 0) {
      failures.push(`${ownership.browserSession}: ${result.error ?? result.stderr ?? `exit ${result.code}`}`);
      continue;
    }
    await forgetOrcaTab(ownership);
  }
  return failures;
}

function containsPageId(value: unknown, page: string): boolean {
  if (Array.isArray(value)) return value.some((nested) => containsPageId(nested, page));
  if (!isRecord(value)) return false;
  if (["browserPageId", "pageId", "page", "id"].some((key) => value[key] === page)) return true;
  return Object.values(value).some((nested) => containsPageId(nested, page));
}

export async function reconcileOrcaTabs(ownerSessionId: string | undefined): Promise<string[]> {
  if (!ownerSessionId) return [];
  const failures: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(orcaOwnershipDirectory());
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    let ownership: OrcaTabOwnership;
    try {
      ownership = JSON.parse(await readFile(join(orcaOwnershipDirectory(), entry), "utf8")) as OrcaTabOwnership;
    } catch {
      continue;
    }
    if (ownership.ownerSessionId !== ownerSessionId || processIsAlive(ownership.ownerPid)) continue;
    const listed = await runOrca(
      ["tab", "list", "--worktree", ownership.worktree, "--json"],
      process.cwd(),
      undefined,
    );
    if (listed.error || listed.code !== 0) {
      failures.push(`${ownership.browserSession}: Orca runtime unavailable for stale-tab recovery`);
      continue;
    }
    let listedValue: unknown;
    try {
      listedValue = JSON.parse(listed.stdout);
    } catch {
      failures.push(`${ownership.browserSession}: Orca returned invalid tab-list JSON`);
      continue;
    }
    if (containsPageId(listedValue, ownership.page)) {
      const closed = await runOrca(
        ["tab", "close", "--worktree", ownership.worktree, "--page", ownership.page, "--json"],
        process.cwd(),
        undefined,
      );
      if (closed.error || closed.code !== 0) {
        failures.push(`${ownership.browserSession}: ${closed.error ?? closed.stderr ?? `exit ${closed.code}`}`);
        continue;
      }
    }
    await rm(join(orcaOwnershipDirectory(), entry), { force: true });
  }
  return failures;
}

export async function orcaRuntimeAvailable(): Promise<boolean> {
  if (!resolveOrca()) return false;
  const result = await runOrca(["status", "--json"], process.cwd(), undefined);
  if (result.error || result.code !== 0 || !result.stdout) return false;
  const parsed = parseOrcaResponse(result.stdout);
  if (!parsed.ok) return false;
  try {
    const raw = JSON.parse(result.stdout) as unknown;
    if (isRecord(raw) && isRecord(raw.result) && isRecord(raw.result.runtime)) {
      return raw.result.runtime.reachable === true;
    }
  } catch {
    return false;
  }
  return true;
}

export async function orcaFooterStatus(
  defaultBrowserSession: string,
  ownerSessionId: string,
): Promise<BrowserFooterStatus | undefined> {
  const current = [...ownedOrcaTabs.values()].find(
    (tab) => tab.ownerSessionId === ownerSessionId,
  );
  const ownership = current ?? await loadOwnedOrcaTab(defaultBrowserSession, ownerSessionId);
  if (!ownership) return undefined;
  const reachable = await orcaRuntimeAvailable();
  return {
    session: ownership.browserSession,
    state: reachable ? "open" : "unreachable",
    mode: "headed",
    current: true,
  };
}

export function orcaInstallHint(): string {
  return ORCA_INSTALL_HINT;
}
