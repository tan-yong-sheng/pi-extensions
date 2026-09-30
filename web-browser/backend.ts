import type { BrowserBackend } from "./core/protocol.ts";
import { agentBrowserBackend } from "./backends/agent-browser.ts";
import {
  orcaBrowserBackend,
  orcaRuntimeAvailable,
} from "./backends/orca.ts";

export type BrowserBackendName = "agent-browser" | "orca";

function configuredBackend(): "agent-browser" | "orca" | "auto" {
  const value = process.env.WEB_BROWSER_TOOL_BACKEND?.trim().toLowerCase();
  if (value === "orca" || value === "auto" || value === "agent-browser") return value;
  return "auto";
}

export function hasOrcaContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.ORCA_WORKTREE_ID?.trim() || env.ORCA_WORKSPACE_ID?.trim());
}

export async function selectBrowserBackend(_cwd: string): Promise<BrowserBackend> {
  const configured = configuredBackend();
  if (configured === "agent-browser") return agentBrowserBackend;
  if (configured === "orca") return orcaBrowserBackend;
  if (hasOrcaContext() && await orcaRuntimeAvailable()) return orcaBrowserBackend;
  return agentBrowserBackend;
}

export function configuredBrowserBackend(): string {
  return configuredBackend();
}

export function backendForName(name: BrowserBackendName): BrowserBackend {
  return name === "orca" ? orcaBrowserBackend : agentBrowserBackend;
}
