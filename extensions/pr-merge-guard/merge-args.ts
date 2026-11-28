import type { MergeTarget } from "./types.ts";
import { DEFAULT_HOSTS, parsePrUrl } from "./command-target.ts";

// ---------------------------------------------------------------------------
// Pure parsing: detect merge attempts in a shell command
// ---------------------------------------------------------------------------

const PR_MERGE_VALUE_FLAGS = new Set([
  "-A", "--author-email",
  "-b", "--body",
  "-F", "--body-file",
  "--match-head-commit",
  "-t", "--subject",
  "-R", "--repo",
]);
const PR_MERGE_BOOL_FLAGS = new Set([
  "--admin", "--auto", "--disable-auto",
  "-d", "--delete-branch",
  "-m", "--merge",
  "-r", "--rebase",
  "-s", "--squash",
]);

/**
 * A pflag boolean, which may be written `--flag=false`. The last occurrence
 * wins, as it does for pflag, so `--disable-auto --disable-auto=false` merges.
 * pflag parses with Go's strconv.ParseBool: `f` and `F` are false, and an
 * unrecognized value makes gh itself exit with an error rather than merge.
 */
function flagValue(inline: string | undefined): boolean {
  if (inline === undefined) return true;
  return !/^(?:false|0|f|no)$/i.test(inline);
}

/** Parse `gh pr merge ...` args (everything after "merge"). */
export function parsePrMergeArgs(args: string[]): MergeTarget | null {
  let repoOverride: string | undefined;
  let admin = false;
  let disableAuto = false;
  let matchHeadCommit: string | undefined;
  let selector: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      // Everything after -- is positional.
      if (selector === undefined && i + 1 < args.length) selector = args[i + 1];
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (name === "--admin") { admin = flagValue(inline); continue; }
      if (name === "--disable-auto") { disableAuto = flagValue(inline); continue; }
      if (PR_MERGE_VALUE_FLAGS.has(name)) {
        if (inline !== undefined) {
          if (name === "-R" || name === "--repo") repoOverride = inline;
          else if (name === "--match-head-commit") matchHeadCommit = inline;
        } else if (i + 1 < args.length) {
          i++;
          if (name === "-R" || name === "--repo") repoOverride = args[i];
          else if (name === "--match-head-commit") matchHeadCommit = args[i];
        }
        continue;
      }
      if (PR_MERGE_BOOL_FLAGS.has(name)) continue;
      // Unknown long flag: skip as boolean (documented ceiling).
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      // Short flag cluster. Handle attached values for value flags.
      const flag = a.slice(0, 2);
      if (PR_MERGE_VALUE_FLAGS.has(flag)) {
        const attached = a.slice(2);
        if (attached.length > 0) {
          if (flag === "-R") repoOverride = attached;
        } else if (i + 1 < args.length) {
          i++;
          if (flag === "-R") repoOverride = args[i];
        }
        continue;
      }
      if (PR_MERGE_BOOL_FLAGS.has(flag)) { if (flag === "--admin") admin = true; continue; }
      // Unknown short cluster: skip.
      continue;
    }
    // Positional: number, url, or branch.
    if (selector === undefined) selector = a;
  }
  // `--disable-auto` cancels a queued auto-merge; it never merges, so it is
  // not a merge attempt and must not be gated.
  if (disableAuto) return null;
  const t: MergeTarget = { label: "gh pr merge", route: "pr-merge", cwd: "" };
  if (repoOverride !== undefined) t.repoOverride = repoOverride;
  if (matchHeadCommit !== undefined) t.matchHeadCommit = matchHeadCommit;
  if (admin) t.admin = true;
  if (selector !== undefined) {
    t.selector = selector;
    const n = Number(selector);
    if (Number.isInteger(n) && n > 0) t.number = n;
    else {
      const parsed = parsePrUrl(selector);
      if (parsed) {
        t.number = parsed.number;
        t.owner = parsed.owner;
        t.repoName = parsed.repo;
        if (!DEFAULT_HOSTS.has(parsed.host.toLowerCase())) {
          t.unverifiable = `the PR URL points at a non-github.com host (${parsed.host})`;
        }
      }
    }
  }
  return t;
}

/** gh api flags that consume a following value token. */
