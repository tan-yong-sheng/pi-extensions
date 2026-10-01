/**
 * The SDK version guard.
 *
 * Extensions resolve the SDK from two different places:
 *
 *   - at runtime, through the copy Pi bundles and aliases into its jiti loader
 *   - at typecheck time, through the copy `npm install` put in node_modules
 *
 * Nothing keeps those two in step. After `pi update` without a re-install, the
 * gate and the watcher would both read `.d.ts` files from the previous SDK and
 * report success while checking the wrong thing — the same shape of failure as
 * a guard that silently stops guarding. This module makes that impossible by
 * comparing the installed types against the version of Pi that is actually
 * running, and failing closed when they disagree or when the running version
 * cannot be determined.
 *
 * Shared by lib/sdk-gate.ts and lib/sdk-watch.ts so the rule lives in one place.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The SDK version whose types are on disk for the typechecker. */
export function installedSdkVersion(): string | null {
  const pkg = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  if (!existsSync(pkg)) return null;
  try {
    return JSON.parse(readFileSync(pkg, "utf8")).version ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve the `pi` executable the user would actually launch.
 *
 * Not `execFileSync("pi", ...)`: `bun run <script>` and `npm run` both prepend
 * `node_modules/.bin` to PATH, and `npm install` puts a `pi` shim there that
 * points at this directory's own devDependency. Shelling out by name would
 * therefore compare the local package against itself and could never detect
 * staleness — precisely the case this module exists to catch. So PATH is
 * scanned while skipping any `node_modules/.bin` segment.
 */
function resolveGlobalPi(): string | null {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    if (/(^|\/)node_modules\/\.bin$/.test(dir)) continue; // local shadow, not the host's pi
    const candidate = join(dir, "pi");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The SDK version of the Pi that is actually running. */
export function runningPiVersion(): { version: string | null; error?: string } {
  const bin = resolveGlobalPi();
  if (!bin) {
    return { version: null, error: "no `pi` on PATH outside node_modules/.bin" };
  }
  try {
    const out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { version: out.trim().split("\n")[0]?.trim() || null };
  } catch (e) {
    return {
      version: null,
      error: e instanceof Error ? e.message.split("\n")[0] : String(e),
    };
  }
}

export interface SdkMatch {
  ok: boolean;
  running: string | null;
  installed: string | null;
  reason?: string;
}

/** Compare the two. `ok` is false whenever staleness cannot be ruled out. */
export function checkSdkMatch(): SdkMatch {
  const installed = installedSdkVersion();
  const running = runningPiVersion();

  if (installed === null) {
    return { ok: false, running: running.version, installed, reason: "not-installed" };
  }
  if (running.version === null) {
    return { ok: false, running: null, installed, reason: "pi-undetectable" };
  }
  if (installed !== running.version) {
    return { ok: false, running: running.version, installed, reason: "mismatch" };
  }
  return { ok: true, running: running.version, installed };
}

/** Print the standard failure block. Plain text, no escapes. */
export function reportSdkMismatch(m: SdkMatch, tool: string): void {
  console.log(`FAIL: ${tool} — the typecheck SDK does not match the running Pi.`);
  if (m.reason === "pi-undetectable") {
    console.log(`  running pi : could not determine (${m.running ?? "no version"})`);
    console.log("  Is `pi` on your PATH? Run this from the same shell that runs Pi.");
  } else {
    console.log(`  running pi   : ${m.running}`);
    console.log(`  node_modules : ${m.installed}`);
  }
  if (m.reason === "not-installed") {
    console.log("  The SDK is not installed. Run `npm install` in the extensions directory.");
  } else if (m.reason === "mismatch" && m.running) {
    console.log("  Update the local SDK to match the running Pi:");
    console.log(
      `    cd ~/.pi/agent/extensions && npm install --save-dev @earendil-works/pi-coding-agent@${m.running}`,
    );
    console.log("  Then verify with `bun run gate`.");
  } else {
    console.log("  Resolve the SDK version mismatch, then verify with `bun run gate`.");
  }
  console.log("  The typecheck is reading .d.ts files from a different SDK than the one executing.");
}
