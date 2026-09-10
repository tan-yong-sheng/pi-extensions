import type { BrowserToolName } from "../tools/catalog.ts";

/**
 * Backend-neutral browser command passed by the Pi tool layer.
 *
 * The public web_browser_* tools describe this command. A backend owns the
 * translation to its CLI or RPC protocol, which keeps Orca support from
 * leaking backend-specific flags into the public namespace.
 */
export type BrowserCommand = {
  tool: BrowserToolName;
  args: Record<string, unknown>;
};

export type BrowserCommandContext = {
  cwd: string;
  signal?: AbortSignal;
  sessionId?: string;
};

export type BrowserTarget = {
  session?: string;
  workspace?: string;
  worktree?: string;
  page?: string;
  profile?: string;
  mode?: "headed" | "headless" | "managed";
};

export type BrowserCapabilities = {
  backend: string;
  tools: Partial<Record<BrowserToolName, "full" | "partial" | "unsupported">>;
  lifecycle: "process" | "tab" | "external";
};

export type BrowserCommandResult = {
  backend: string;
  command: string[];
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
};

export type BrowserResult = BrowserCommandResult;

export interface BrowserBackend {
  readonly name: string;
  readonly capabilities?: BrowserCapabilities;
  execute(
    command: BrowserCommand,
    context: BrowserCommandContext,
  ): Promise<BrowserCommandResult>;
}
