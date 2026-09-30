// Native Pi integration for web browser automation.
// The loader remains active while action tools are enabled lazily.

import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { isAbsolute, resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { boundedText } from "../lib/output-limits.ts";
import {
  TOOL_NAMES,
  TOOL_DEFINITIONS,
  isSessionScopedTool,
  stableToolNames,
  type BrowserToolName,
} from "./tools/catalog.ts";
import { deriveBrowserSession } from "./tools/session.ts";
import {
  selectBrowserBackend,
  configuredBrowserBackend,
  hasOrcaContext,
} from "./backend.ts";
import {
  cleanupOrcaTabs,
  orcaFooterStatus,
  orcaInstallHint,
  orcaRuntimeAvailable,
  reconcileOrcaTabs,
  resolveOrca,
} from "./backends/orca.ts";
import {
  INSTALL_HINT,
  MAX_OUTPUT_CHARS,
  browserFooterStatus,
  browserFooterText,
  cleanupBrowserSessions,
  reconcileBrowserSessions,
  booleanArg,
  flattenArguments,
  isRecord,
  resolvedBrowser,
  stringArg,
} from "./backends/agent-browser.ts";
import { imageContent, resultText, screenshotPath } from "./tools/results.ts";

const LOADER_TOOL_NAME = "web_browser";
const TOOL_PREFIX = "web_browser_";
const ACTIVE_TOOLS_ENTRY = "web-browser-active-tools";
const EXTENSION_VERSION = "web-browser-v4";
const NATIVE_TOOL_NAME_SET = new Set(
  TOOL_NAMES.map((name) => `${TOOL_PREFIX}${name}`),
);

const BROWSER_FOOTER_STATUS_KEY = "web-browser";
const BROWSER_FOOTER_POLL_MS = 3_000;
const LIGHT_BLUE_BG = "\x1b[48;2;183;223;255m";
const LIGHT_BLUE_FG = "\x1b[38;2;11;70;110m";
const ANSI_RESET = "\x1b[0m";

function reportLifecycleFailures(
  failures: string[],
  logMessage: string,
  notification: string,
  hasUI: boolean,
  notify: (message: string) => void,
): void {
  if (failures.length === 0) return;
  console.error(`[web-browser] ${logMessage}: ${failures.join("; ")}`);
  if (hasUI) notify(notification);
}

function lightBlue(value: string): string {
  return `${LIGHT_BLUE_BG}${LIGHT_BLUE_FG}${value}${ANSI_RESET}`;
}

type BrowserFooterContext = {
  ui: {
    setStatus: (key: string, value: string | undefined) => void;
  };
  sessionManager: { getSessionId: () => string };
  cwd: string;
};

let browserFooterTimer: ReturnType<typeof setInterval> | null = null;
let browserFooterContext: BrowserFooterContext | null = null;
let browserFooterSessionId: string | null = null;
let browserFooterPollInFlight = false;

function renderArguments(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(
      ([, value]) => value !== undefined && value !== null && value !== "",
    )
    .map(([key, value]) => {
      let text = typeof value === "string" ? value : JSON.stringify(value);
      if (text.length > 60) text = `${text.slice(0, 57)}...`;
      return `${key}=${/\s|["\\]/.test(text) ? JSON.stringify(text) : text}`;
    })
    .join(" ");
}
function nativeName(tool: BrowserToolName): string {
  return `${TOOL_PREFIX}${tool}`;
}

function stopBrowserFooter(): void {
  if (browserFooterTimer) clearInterval(browserFooterTimer);
  browserFooterTimer = null;
  browserFooterContext?.ui.setStatus(BROWSER_FOOTER_STATUS_KEY, undefined);
  browserFooterContext = null;
  browserFooterSessionId = null;
  browserFooterPollInFlight = false;
}

async function refreshBrowserFooter(): Promise<void> {
  if (!browserFooterContext || browserFooterPollInFlight) return;
  const context = browserFooterContext;
  const ownerSessionId = browserFooterSessionId;
  if (!ownerSessionId) return;
  browserFooterPollInFlight = true;
  try {
    const defaultBrowserSession = deriveBrowserSession({
      workspace: context.cwd,
      profile: process.env.WEB_BROWSER_TOOL_PROFILE,
    }).session;
    const backend = await selectBrowserBackend(context.cwd);
    const orcaSelected = backend.name === "orca" ||
      (configuredBrowserBackend() === "auto" && hasOrcaContext());
    const status = orcaSelected
      ? await orcaFooterStatus(defaultBrowserSession, ownerSessionId)
      : await browserFooterStatus(defaultBrowserSession, ownerSessionId);
    if (browserFooterContext !== context || browserFooterSessionId !== ownerSessionId) return;
    const label = browserFooterText(status);
    context.ui.setStatus(
      BROWSER_FOOTER_STATUS_KEY,
      label ? lightBlue(` ${label} `) : undefined,
    );
  } catch {
    // Footer status is advisory. Browser tool calls report actionable errors.
  } finally {
    browserFooterPollInFlight = false;
  }
}

function startBrowserFooter(context: BrowserFooterContext): void {
  stopBrowserFooter();
  browserFooterContext = context;
  browserFooterSessionId = context.sessionManager.getSessionId();
  void refreshBrowserFooter();
  browserFooterTimer = setInterval(() => void refreshBrowserFooter(), BROWSER_FOOTER_POLL_MS);
}

function restoreActiveTools(ctx: {
  sessionManager: { getBranch(): readonly unknown[] };
}): BrowserToolName[] {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== ACTIVE_TOOLS_ENTRY
    )
      continue;
    if (!isRecord(entry.data) || !Array.isArray(entry.data.tools)) continue;
    return entry.data.tools.filter(
      (name: unknown): name is BrowserToolName =>
        typeof name === "string" &&
        TOOL_NAMES.includes(name as BrowserToolName),
    );
  }
  return [];
}

function matchingTools(query: string): BrowserToolName[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return TOOL_NAMES.map((name) => {
    const definition = TOOL_DEFINITIONS[name];
    const haystack =
      `${name} ${definition.title} ${definition.description}`.toLowerCase();
    const score = terms.reduce(
      (total, term) => total + (haystack.includes(term) ? 1 : 0),
      0,
    );
    return { name, score };
  })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        right.score - left.score || left.name.localeCompare(right.name),
    )
    .slice(0, 3)
    .map(({ name }) => name);
}

export default function webBrowserExtension(pi: ExtensionAPI) {
  let enabledTools = new Set<BrowserToolName>();

  for (const tool of TOOL_NAMES) {
    const definition = TOOL_DEFINITIONS[tool];
    pi.registerTool({
      name: nativeName(tool),
      label: `Browser: ${definition.title}`,
      description: definition.description,
      parameters: definition.parameters,
      executionMode: "sequential",
      prepareArguments: flattenArguments,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const normalized = flattenArguments(params);
        const args = isRecord(normalized) ? normalized : {};
        const sessionInfo = isSessionScopedTool(tool)
          ? deriveBrowserSession({
              explicitSession: args.session,
              agentId: process.env.WEB_BROWSER_TOOL_AGENT_ID,
              workspace: ctx.cwd,
              profile: process.env.WEB_BROWSER_TOOL_PROFILE,
            })
          : undefined;
        const effectiveArgs = sessionInfo
          ? { ...args, session: sessionInfo.session }
          : args;
        const backend = await selectBrowserBackend(ctx.cwd);
        const result = await backend.execute(
          { tool, args: effectiveArgs },
          {
            cwd: ctx.cwd,
            signal,
            sessionId: ctx.sessionManager.getSessionId(),
          },
        );
        const failed = result.error !== undefined || result.code !== 0;
        const body = result.error
          ? `${result.error}${result.stderr ? `\n${result.stderr.trim()}` : ""}`
          : result.stdout || result.stderr;
        // Typed from the SDK's own result shape rather than a hand-written
        // `Record<string, unknown>`, which is too loose to satisfy
        // AgentToolResult: `content` must be (TextContent | ImageContent)[].
        // Deriving it here means a future SDK change to that union surfaces
        // here instead of silently passing through jiti.
        const content: AgentToolResult<unknown>["content"] = [
          {
            type: "text",
            text: boundedText(
              body || "(no output)",
              MAX_OUTPUT_CHARS,
              `${result.backend} output`,
            ),
          },
        ];
        let savedPath: string | undefined;
        if (!failed && tool === "screenshot") {
          const requestedPath = stringArg(effectiveArgs.path);
          savedPath = requestedPath
            ? isAbsolute(requestedPath)
              ? requestedPath
              : resolve(ctx.cwd, requestedPath)
            : screenshotPath(result.stdout, ctx.cwd);
          const image = await imageContent(savedPath);
          if (image) content.push(image);
        }
        const errorDetails = result.errorCode
          ? {
              ...(result.errorDetails ?? {}),
              code: result.errorCode,
              message: body || result.errorCode,
            }
          : undefined;
        return {
          content,
          details: {
            web_browser_version: EXTENSION_VERSION,
            browser: true,
            tool,
            command: result.command,
            backend: result.backend,
            capabilities: backend.capabilities,
            ...(sessionInfo
              ? {
                  web_browser_session: sessionInfo.session,
                  web_browser_session_source: sessionInfo.source,
                }
              : {}),
            ...(tool === "doctor" && booleanArg(effectiveArgs.fix)
              ? { destructive: true }
              : {}),
            ok: !failed,
            path: savedPath,
            error: failed ? body : undefined,
            ...(errorDetails
              ? { error_code: result.errorCode, error_details: errorDetails }
              : {}),
          },
          isError: failed,
        };
      },
      renderCall(args, theme, context) {
        const text =
          (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        text.setText(
          theme.fg("toolTitle", theme.bold(`${nativeName(tool)} `)) +
            theme.fg("muted", renderArguments(isRecord(args) ? args : {})),
        );
        return text;
      },
      renderResult(result, options, theme, context) {
        const text =
          (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const status = context.isError
          ? theme.fg("error", "error")
          : theme.fg("success", "ok");
        const badge = `${theme.fg("muted", "[")}tool=${tool} | ${status}${theme.fg("muted", "]")}`;
        const body = resultText(result);
        text.setText(
          options.expanded || context.isError
            ? `${badge}${body ? `\n\n${boundedText(body, 400, "browser error")}` : ""}`
            : badge,
        );
        return text;
      },
    });
  }

  pi.registerTool({
    name: LOADER_TOOL_NAME,
    label: "Browser Tools",
    description:
      "Enable native browser tools starting next turn. Choose exact tool names or search by capability. Use web_browser before calling a web_browser_* tool that is not active.",
    promptSnippet:
      "Enable browser automation tools only when browser interaction is needed",
    promptGuidelines: [
      "Use web_browser before calling a web_browser_* tool when the required tool is not active.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        tools: {
          type: "array",
          items: { type: "string", enum: TOOL_NAMES },
          minItems: 1,
          uniqueItems: true,
          description: "Exact browser tools to enable.",
        },
        query: {
          type: "string",
          minLength: 1,
          description:
            "Capability to search for when exact tool names are not known.",
        },
      },
    },
    renderCall(args, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      text.setText(
        theme.fg("toolTitle", theme.bold(`${LOADER_TOOL_NAME} `)) +
          theme.fg("muted", renderArguments(isRecord(args) ? args : {})),
      );
      return text;
    },
    renderResult(result, options, theme, context) {
      const text =
        (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
      const status = context.isError
        ? theme.fg("error", "error")
        : theme.fg("success", "ok");
      const badge = `${theme.fg("muted", "[")}loader | ${status}${theme.fg("muted", "]")}`;
      const body = resultText(result);
      text.setText(options.expanded && body ? `${badge}\n\n${body}` : badge);
      return text;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const requested = Array.isArray(params?.tools)
        ? params.tools.filter(
            (name): name is BrowserToolName =>
              typeof name === "string" &&
              TOOL_NAMES.includes(name as BrowserToolName),
          )
        : [];
      const selected = [
        ...new Set([
          ...requested,
          ...(typeof params?.query === "string"
            ? matchingTools(params.query)
            : []),
        ]),
      ];
      if (selected.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No matching tools. Choose one of: ${TOOL_NAMES.join(", ")}.`,
            },
          ],
          details: {
            web_browser_version: EXTENSION_VERSION,
            added: [],
            matches: [],
          },
        };
      }
      const backend = await selectBrowserBackend(ctx.cwd);
      if (backend.name === "agent-browser" && !resolvedBrowser()) {
        return {
          content: [{ type: "text", text: `error: ${INSTALL_HINT}` }],
          details: {
            web_browser_version: EXTENSION_VERSION,
            added: [],
            matches: selected,
          },
          isError: true,
        };
      }

      // Keep every currently active tool and only add the requested tools.
      // This preserves Pi's additive dynamic-tool/deferred-loading behavior.
      const active = pi.getActiveTools();
      const additions = selected
        .map(nativeName)
        .filter((name) => !active.includes(name));
      enabledTools = new Set([...enabledTools, ...selected]);
      pi.setActiveTools(
        stableToolNames([...active, LOADER_TOOL_NAME, ...additions]),
      );
      pi.appendEntry(ACTIVE_TOOLS_ENTRY, {
        tools: stableToolNames([...enabledTools]),
      });
      return {
        content: [
          {
            type: "text",
            text:
              additions.length > 0
                ? `Enabled browser tool(s) starting next turn: ${selected.join(", ")}`
                : `Browser tool(s) already active: ${selected.join(", ")}`,
          },
        ],
        details: {
          web_browser_version: EXTENSION_VERSION,
          added: additions,
          matches: selected,
        },
      };
    },
  });

  pi.on("tool_execution_end", (event) => {
    if (event.toolName === "web_browser_open" || event.toolName === "web_browser_close") {
      void refreshBrowserFooter();
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopBrowserFooter();
    const failures = [
      ...(await cleanupBrowserSessions()),
      ...(await cleanupOrcaTabs()),
    ];
    reportLifecycleFailures(
      failures,
      "session cleanup failed",
      `web-browser: could not clean up ${failures.length} browser session${failures.length === 1 ? "" : "s"}.`,
      ctx.hasUI,
      (message) => ctx.ui.notify(message, "warning"),
    );
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.hasUI) {
      startBrowserFooter({
        ui: ctx.ui,
        sessionManager: ctx.sessionManager,
        cwd: ctx.cwd,
      });
    }
    const failures = [
      ...(await reconcileBrowserSessions(ctx.sessionManager.getSessionId())),
      ...(await reconcileOrcaTabs(ctx.sessionManager.getSessionId())),
    ];
    reportLifecycleFailures(
      failures,
      "stale session reconciliation failed",
      `web-browser: could not reconcile ${failures.length} stale browser session${failures.length === 1 ? "" : "s"}.`,
      ctx.hasUI,
      (message) => ctx.ui.notify(message, "warning"),
    );
    enabledTools = new Set(restoreActiveTools(ctx));
    const active = pi
      .getActiveTools()
      .filter((name) => !NATIVE_TOOL_NAME_SET.has(name));
    pi.setActiveTools(
      stableToolNames([
        ...active,
        LOADER_TOOL_NAME,
        ...[...enabledTools].map(nativeName),
      ]),
    );
    const selectedBackend = await selectBrowserBackend(ctx.cwd);
    if (selectedBackend.name === "agent-browser" && !resolvedBrowser())
      ctx.ui.notify(`web-browser: ${INSTALL_HINT}`, "warning");
    if (configuredBrowserBackend() === "orca") {
      if (!resolveOrca()) {
        ctx.ui.notify(`web-browser: ${orcaInstallHint()}`, "warning");
      } else if (!(await orcaRuntimeAvailable())) {
        ctx.ui.notify("web-browser: Orca runtime is unavailable; start Orca or run `orca serve`", "warning");
      }
    }
  });
}
