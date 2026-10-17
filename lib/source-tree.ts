/**
 * One walker for "which files are this checkout's own source".
 *
 * Four tools used to carry their own copy of this loop, with hand-maintained
 * skip lists that had already drifted from each other, and all of them walked
 * into `.worktrees/` — which .gitignore classifies as not-source. The
 * consequences were measurable, not theoretical:
 *
 *   - the SDK gate's file count depended on which worktrees happened to exist
 *     on the machine (28 in a lone worktree, 172 in the main checkout beside
 *     five of them), so the number could not be compared across checkouts;
 *   - a single hostile byte in a file inside one worktree failed the main
 *     checkout's hygiene test;
 *   - sdk-watch derived watched SDK symbols from those files (9 -> 11 pi-tui
 *     symbols, both additions coming only from gitignored paths), and the
 *     snapshot it writes is a committed artifact that has to hold for any
 *     checkout.
 *
 * The copies also compared a basename against `PROBE_DIR` ("lib/.probes"),
 * which can never match, so sdk-watch's own generated probe files were walked
 * whenever a crashed run left them behind. Both forms are handled here, in one
 * place, because "what counts as our source" is one fact.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PROBE_DIR } from "./managed.ts";

/**
 * Directory names skipped at any depth. `node_modules`, `.git` and `.lavish`
 * hold dependencies and tool artifacts; `.worktrees/` holds sibling checkouts
 * of this same repository; `.probes` is sdk-watch's generated scratch space.
 */
export const NON_SOURCE_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".lavish",
  ".worktrees",
  PROBE_DIR.slice(PROBE_DIR.lastIndexOf("/") + 1),
]);

/**
 * Every file under `dir` whose name ends with `ext`, as paths relative to
 * `dir` (forward slashes) so callers can compare them against committed
 * path lists without a second normalization step.
 *
 * Symlinks are never followed, which is `lstatSync` rather than `statSync` for
 * a measured reason: stat resolves links, so a link to an ancestor recursed
 * until the kernel failed the lookup with ELOOP and took the whole scan down
 * with it, and a link pointing out of the tree made the scan return files that
 * are not this checkout's. Both are the failure this module exists to prevent,
 * so a symlink is treated as not ours, directory or file. Skipping every link
 * entry rather than only link directories matters because a link to a `.ts`
 * file is not a directory under lstat: it falls through to the extension test,
 * and its target's bytes are read as this checkout's source. The cost is that
 * a deliberately symlinked source file or directory is skipped rather than
 * scanned; no checkout of this repository has one.
 */
export function walkSourceFiles(dir: string, options: { ext?: string } = {}): string[] {
  const ext = options.ext ?? ".ts";
  const out: string[] = [];
  const visit = (current: string, rel: string): void => {
    for (const entry of readdirSync(current)) {
      if (NON_SOURCE_DIRS.has(entry)) continue;
      const full = join(current, entry);
      const relFull = rel === "" ? entry : `${rel}/${entry}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(full, relFull);
      else if (entry.endsWith(ext)) out.push(relFull);
    }
  };
  visit(dir, "");
  return out;
}
