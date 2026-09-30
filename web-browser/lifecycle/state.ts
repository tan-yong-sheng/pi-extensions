import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Browser state location and footer status shape.
 *
 * Both adapters persist ownership records under this cache root (in
 * backend-specific subdirectories) and both footer reporters return the
 * same status shape. This module owns the location policy and the shared
 * shape; each adapter keeps its own resource-specific lifecycle actions.
 */

export type BrowserMode = "headed" | "headless";

export type BrowserFooterStatus = {
  session: string;
  state: "open" | "shared" | "unreachable" | "unknown";
  mode?: BrowserMode;
  current: boolean;
};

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
