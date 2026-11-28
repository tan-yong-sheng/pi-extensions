/**
 * pr-merge-guard - block `gh pr merge` (and `gh api` merge mutations) unless
 * the pull request satisfies the merge criteria this guard enforces.
 *
 * Motivation: agents have merged PRs while review threads were still
 * unresolved, because nothing on the client side stopped a raw
 * `gh pr merge 176`. GitHub's "Require conversation resolution before
 * merging" ruleset covers the public repos, but the private
 * pi-extensions repo cannot use rulesets on the free plan, and rulesets
 * do not cover every bypass surface anyway. This guard is the client-side
 * layer that works for every repo and every merge spelling.
 *
 * Criteria enforced (all must hold):
 *   - not a draft
 *   - no merge conflicts (mergeable != CONFLICTING, mergeStateStatus != DIRTY)
 *   - not behind the base branch (mergeStateStatus != BEHIND)
 *   - mergeability resolved (not UNKNOWN; fail closed, retry)
 *   - not blocked by branch protection (mergeStateStatus != BLOCKED)
 *   - no reviewer requested changes (reviewDecision != CHANGES_REQUESTED)
 *   - zero unresolved review threads (isResolved == false count == 0)
 *   - CI/checks not failing or still running (statusCheckRollup.state)
 *
 * Two extra guarantees:
 *   - the guard reports the exact head commit it validated, and re-reads the
 *     head right before allowing the merge, so a PR that moved under us is
 *     blocked instead of merged;
 *   - resolving a review thread requires a disposition ("addressed" or
 *     "non-actionable", the latter with a reason), so threads cannot be
 *     closed wholesale just to satisfy the guard.
 *
 * `--admin` always blocks (it bypasses every requirement). `--auto` is
 * evaluated like a merge, because arming auto-merge is a delayed bypass.
 *
 * Detection reuses the same shell-walking approach as git-trunk-commit-guard:
 * env assignments, wrappers (`env`, `command`, `nice`, `timeout`, ...), shell
 * keywords, `cd`/`pushd`/`popd` cwd tracking, subshell scoping, `$()`/backtick
 * inner commands, and `bash -c`/`eval` payloads are all unwrapped before the
 * `gh` call is recognized. Anything the walker cannot resolve statically is
 * treated conservatively (the command is still inspected; only the cwd is
 * marked unresolved, which fails closed at fetch time).
 *
 * Documented ceilings (same class as the git guards): the walker cannot see
 * through `$VAR` command names, aliases, functions, script files, base64, or
 * a `gh` binary reached through a wrapper the walker does not model. Those
 * are out of scope for a client-side guard; the GitHub ruleset remains the
 * server-side backstop where available.
 */

import { execFile } from "node:child_process";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { splitSegments, splitTokens, extractInnerCommands } from "./lib/shell-tokenize.ts";
import { base, applyCd, type CwdState } from "./lib/git-command.ts";
import { unwrapPrefixes, SHELLS, shellPayload } from "./git-trunk-commit-guard.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A statically-detected PR merge attempt. */
export interface MergeTarget {
  /** Explicit repo override ("OWNER/REPO" or "HOST/OWNER/REPO") from -R/--repo or GH_REPO. */
  repoOverride?: string;
  /** PR number when statically known (numeric positional, URL, or REST/GraphQL path). */
  number?: number;
  /** owner/repo parsed from a PR URL or REST path (authoritative over repoOverride). */
  owner?: string;
  repoName?: string;
  /** PR selector positional (number/url/branch) to resolve via `gh pr view`. */
  selector?: string;
  /** `--admin` bypass flag: always block. */
  admin?: boolean;
  /** GraphQL mergePullRequest whose owner/repo/number could not all be resolved. */
  graphqlIncomplete?: boolean;
  /** Why this route cannot be validated at all (file-backed query, foreign host). */
  unverifiable?: string;
  /** Literal pullRequestId from a mergePullRequest mutation, when present. */
  pullRequestId?: string;
  /** Merge route: only `gh pr merge` can carry the head pin. */
  route?: "pr-merge" | "api";
  /** `--match-head-commit` the caller already passed, when present. */
  matchHeadCommit?: string;
  cwd: string;
  /** True when the cwd could not be resolved statically (cd through a variable, etc.). */
  unresolvedCwd?: boolean;
  /** Short human description for block messages. */
  label: string;
}

/** The PR facts the guard evaluates. */
export interface PrSnapshot {
  number: number;
  state: string;
  isDraft: boolean;
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  headRefOid: string | null;
  url: string;
  rollupState: string | null;
  unresolvedThreads: number;
  threadsTruncated: boolean;
}

export interface MergeVerdict {
  allow: boolean;
  reasons: string[];
}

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
 */
function flagValue(inline: string | undefined): boolean {
  if (inline === undefined) return true;
  return !/^(?:false|0|no)$/i.test(inline);
}

/** Parse `gh pr merge ...` args (everything after "merge"). */
function parsePrMergeArgs(args: string[]): MergeTarget | null {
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
const GH_API_VALUE_FLAGS = new Set([
  "-X", "--method",
  "-f", "--raw-field",
  "-F", "--field",
  "-H", "--header",
  "--input",
  "-q", "--jq",
  "--template",
  "--cache",
  "-p", "--preview",
  "--hostname",
]);

const REST_MERGE_RE = /(?:^|\/)repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge\/?$/;
const PR_URL_RE = /https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

/**
 * Insert `--match-head-commit <oid>` right after the `gh pr merge` keyword so
 * GitHub itself refuses the merge if the head moved after we validated it.
 * Returns null when the command cannot be rewritten safely.
 */
/** True when `index` sits inside a single-, double-, or backtick quote. */
function isQuoted(text: string, index: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < index; i++) {
    const ch = text[i];
    if (quote === null) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    } else if (ch === quote && !(quote !== "'" && text[i - 1] === "\\")) {
      quote = null;
    }
  }
  return quote !== null;
}

/** True when only separators and spacing precede `index`: it starts a command. */
function startsCommand(text: string, index: number): boolean {
  let i = index - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 0) return true;
  return ";|&(\n".includes(text[i]);
}

/** True when two oids name the same commit, allowing an abbreviated one. */
export function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
}

export function injectMatchHeadCommit(command: string, oid: string): string | null {
  if (!/^[0-9a-f]{7,40}$/i.test(oid)) return null;
  if (command.includes("--match-head-commit")) return null;
  // Only a real command counts: `gh pr merge` inside a --body string or an
  // `echo` argument must not receive the flag while the merge goes unpinned.
  const matches = [...command.matchAll(/\bgh\s+pr\s+merge\b/g)].filter((m) => {
    const at = m.index ?? 0;
    return !isQuoted(command, at) && startsCommand(command, at);
  });
  if (matches.length !== 1) return null;
  const match = matches[0];
  const at = (match.index ?? 0) + match[0].length;
  return `${command.slice(0, at)} --match-head-commit ${oid}${command.slice(at)}`;
}

/** Parse a GitHub PR URL into owner/repo/number, keeping the host for the host check. */
export function parsePrUrl(url: string): { owner: string; repo: string; number: number; host: string } | null {
  const m = PR_URL_RE.exec(url);
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  const host = /https?:\/\/([^/]+)\//.exec(url)?.[1] ?? "github.com";
  return { owner: m[1], repo: m[2], number, host };
}

const DEFAULT_HOSTS = new Set(["github.com", "www.github.com"]);

/** True when a repo override (OWNER/REPO or HOST/OWNER/REPO) points at github.com. */
export function isDefaultHost(repoSpec: string): boolean {
  const parts = repoSpec.split("/").filter((p) => p.length > 0);
  if (parts.length <= 2) return true;
  return DEFAULT_HOSTS.has(parts[0].toLowerCase());
}

/** Parse a REST merge endpoint path into owner/repo/number. */
export function parseRestMergeEndpoint(endpoint: string): { owner: string; repo: string; number: number } | null {
  const m = REST_MERGE_RE.exec(endpoint);
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  return { owner: m[1], repo: m[2], number };
}

/** Parse `gh api ...` args. */
function parseGhApiArgs(args: string[]): MergeTarget | null {
  let method = "GET";
  let sawInput = false;
  let hostnameFlag: string | undefined;
  const positionals: string[] = [];
  const fields: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      for (let j = i + 1; j < args.length; j++) positionals.push(args[j]);
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (name === "--method" || name === "-X") {
        if (inline !== undefined) method = inline.toUpperCase();
        else if (i + 1 < args.length) { i++; method = args[i].toUpperCase(); }
        continue;
      }
      if (name === "--raw-field" || name === "--field" || name === "-f" || name === "-F") {
        let fv: string | undefined = inline;
        if (fv === undefined && i + 1 < args.length) { i++; fv = args[i]; }
        if (fv !== undefined) fields.push(fv);
        continue;
      }
      if (name === "--input") {
        sawInput = true;
        if (inline === undefined && i + 1 < args.length) i++;
        continue;
      }
      if (name === "--hostname") {
        hostnameFlag = inline;
        if (hostnameFlag === undefined && i + 1 < args.length) {
          i++;
          hostnameFlag = args[i];
        }
        continue;
      }
      if (GH_API_VALUE_FLAGS.has(name)) {
        if (inline === undefined && i + 1 < args.length) i++;
        continue;
      }
      // Boolean gh api flags (--paginate, --slurp, --include, --silent, ...): skip.
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const flag = a.slice(0, 2);
      if (flag === "-X" || flag === "-f" || flag === "-F") {
        const attached = a.slice(2);
        if (flag === "-X") {
          if (attached.length > 0) method = attached.toUpperCase();
          else if (i + 1 < args.length) { i++; method = args[i].toUpperCase(); }
        } else {
          let fv = attached.length > 0 ? attached : undefined;
          if (fv === undefined && i + 1 < args.length) { i++; fv = args[i]; }
          if (fv !== undefined) fields.push(fv);
        }
        continue;
      }
      if (GH_API_VALUE_FLAGS.has(flag)) {
        if (a.length === 2 && i + 1 < args.length) i++;
        continue;
      }
      continue;
    }
    positionals.push(a);
  }

  const endpoint = positionals[0];
  if (endpoint === undefined) return null;

  // GraphQL merge mutation.
  const isGraphql = endpoint === "graphql" || positionals.some((p) => p === "graphql");
  if (isGraphql) {
    const queryField = fields.find((f) => f.startsWith("query="));
    const query = queryField ? queryField.slice("query=".length) : "";
    // A query read from a file, stdin, or --input cannot be inspected, so a
    // mergePullRequest inside it would skip every check. Refuse that route.
    if (queryField === undefined || query.startsWith("@")) {
      if (sawInput || query.startsWith("@")) {
        return {
          label: "gh api graphql mergePullRequest",
          route: "api",
          cwd: "",
          unverifiable:
            "the GraphQL query is read from a file or stdin, so a mergePullRequest inside it cannot be inspected",
        };
      }
      return null;
    }
    // A literal query that cannot merge is not a merge site, whatever host it
    // reads from: only an actual mutation needs the host check below.
    if (!query.includes("mergePullRequest")) return null;
    if (hostnameFlag !== undefined && !DEFAULT_HOSTS.has(hostnameFlag.toLowerCase())) {
      return {
        label: "gh api graphql mergePullRequest",
        route: "api",
        cwd: "",
        unverifiable: `the request targets a non-github.com host (${hostnameFlag})`,
      };
    }
    const t: MergeTarget = { label: "gh api graphql mergePullRequest", route: "api", graphqlIncomplete: true, cwd: "" };
    let owner: string | undefined;
    let repo: string | undefined;
    let number: number | undefined;
    for (const f of fields) {
      const eq = f.indexOf("=");
      if (eq === -1) continue;
      const key = f.slice(0, eq);
      const val = f.slice(eq + 1);
      if (key === "owner") owner = val;
      else if (key === "repo") repo = val;
      else if (key === "number") {
        const n = Number(val);
        if (Number.isInteger(n) && n > 0) number = n;
      }
    }
    // mergePullRequest merges pullRequestId; owner/repo/number only describe
    // the query variables. A literal id (or a variable holding one) can name a
    // different PR than the one the variables point at, so it is checked
    // against the resolved target before the merge is allowed.
    const literal = /pullRequestId\s*:\s*"([^"]+)"/.exec(query);
    const variable = /pullRequestId\s*:\s*\$(\w+)/.exec(query);
    if (literal) t.pullRequestId = literal[1];
    else if (variable) {
      const f = fields.find((x) => x.startsWith(`${variable[1]}=`));
      if (f) t.pullRequestId = f.slice(variable[1].length + 1);
    }
    if (owner && repo && number !== undefined) {
      t.owner = owner;
      t.repoName = repo;
      t.number = number;
      t.graphqlIncomplete = false;
    }
    return t;
  }

  // REST merge: PUT/PATCH repos/{o}/{r}/pulls/{n}/merge
  if (method === "PUT" || method === "PATCH") {
    for (const p of positionals) {
      const parsed = parseRestMergeEndpoint(p);
      if (parsed) {
        return {
          label: `gh api ${p}`,
          route: "api",
          owner: parsed.owner,
          repoName: parsed.repo,
          number: parsed.number,
          cwd: "",
        };
      }
    }
  }
  return null;
}

/** Recognize a `gh` invocation and return its merge target, or null. */
function parseGhCall(toks: string[]): MergeTarget | null {
  if (toks.length < 2) return null;
  if (base(toks[0]) !== "gh") return null;
  const sub = toks[1];
  if (sub === "pr" && toks[2] === "merge") {
    const t = parsePrMergeArgs(toks.slice(3));
    if (t) return t;
    return null;
  }
  if (sub === "api") {
    return parseGhApiArgs(toks.slice(2));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shell walking: find every merge attempt in a command string
// ---------------------------------------------------------------------------

/**
 * Find all PR merge attempts in a shell command, tracking cwd through
 * cd/pushd/popd and subshells. Mirrors findGitCallSitesIn.
 */
export function findMergeSites(command: string, sessionCwd: string): MergeTarget[] {
  return findMergeSitesIn(command, { path: sessionCwd });
}

function findMergeSitesIn(command: string, start: CwdState): MergeTarget[] {
  const sites: MergeTarget[] = [];
  let cur: CwdState = { ...start };
  const stack: CwdState[] = [];
  for (const seg of splitSegments(command)) {
    if (seg === "(") { stack.push(cur); continue; }
    if (seg === ")") { if (stack.length > 0) cur = stack.pop() as CwdState; continue; }
    for (const inner of extractInnerCommands(seg)) {
      // Inner commands inherit the current cwd at this point.
      for (const site of findMergeSitesIn(inner, cur)) sites.push(site);
    }
    const { rest: stripped, scans, env } = unwrapPrefixes(splitTokens(seg));
    for (const payload of scans) {
      for (const site of findMergeSitesIn(payload, cur)) sites.push(site);
    }
    if (stripped.length === 0) continue;
    const head = base(stripped[0]);
    if (head === "cd" || head === "pushd" || head === "popd") {
      cur = applyCd(stripped, cur);
      continue;
    }
    if (SHELLS.has(head)) {
      const payload = shellPayload(stripped);
      if (payload !== null) {
        for (const site of findMergeSitesIn(payload, cur)) sites.push(site);
      }
      continue;
    }
    const target = parseGhCall(stripped);
    if (!target) continue;
    const ghRepo = env.GH_REPO;
    if (ghRepo && !target.repoOverride && !target.owner) {
      target.repoOverride = ghRepo;
    }
    // The host check belongs after the override is applied: GH_REPO can name a
    // host that -R never did, and checking earlier would read the PR on the
    // default server while the merge lands on the enterprise one.
    if (target.repoOverride !== undefined && !target.unverifiable && !isDefaultHost(target.repoOverride)) {
      target.unverifiable = `the repository override targets a non-github.com host (${target.repoOverride.split("/")[0]})`;
    }
    target.cwd = cur.path;
    if (cur.unresolved) target.unresolvedCwd = true;
    sites.push(target);
  }
  return sites;
}

// ---------------------------------------------------------------------------
// Pure merge-criteria evaluation
// ---------------------------------------------------------------------------

/** Decide whether a PR snapshot may be merged. */
export function evaluateMerge(pr: PrSnapshot): MergeVerdict {
  // Merged/closed PRs are gh's problem, not ours; let gh report the error.
  if (pr.state !== "OPEN") return { allow: true, reasons: [] };
  const reasons: string[] = [];
  if (pr.isDraft) reasons.push("PR is a draft");
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    reasons.push("PR has merge conflicts with the base branch");
  }
  if (pr.mergeStateStatus === "BEHIND") reasons.push("PR is behind the base branch");
  if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") {
    reasons.push("GitHub is still computing mergeability; retry in a moment");
  }
  if (pr.mergeStateStatus === "BLOCKED") {
    reasons.push("GitHub reports the merge is blocked (branch protection or required checks)");
  }
  if (pr.reviewDecision === "CHANGES_REQUESTED") reasons.push("a reviewer requested changes");
  if (pr.threadsTruncated) {
    reasons.push("too many review threads to verify (>1000); resolve manually");
  } else if (pr.unresolvedThreads > 0) {
    reasons.push(`${pr.unresolvedThreads} unresolved review thread(s)`);
  }
  const rollup = pr.rollupState;
  if (rollup === "FAILURE" || rollup === "ERROR") {
    reasons.push(`CI/checks failing (statusCheckRollup=${rollup})`);
  } else if (rollup === "PENDING" || rollup === "EXPECTED") {
    reasons.push(`CI/checks still running (statusCheckRollup=${rollup})`);
  }
  return { allow: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// gh invocation (injectable for tests)
// ---------------------------------------------------------------------------

export interface GhResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export type GhRunner = (args: string[], cwd: string | undefined) => Promise<GhResult>;

let cachedGhPath: string | undefined;

/**
 * Resolve the gh binary. Prefer PATH (which honors sandbox shims and user
 * installs) over a hard-coded path; PI_PR_GUARD_GH overrides for tests.
 * We deliberately do NOT use resolveExecutable here: it can pin a system
 * path (e.g. /usr/bin/gh) that the sandbox denies, bypassing the PATH shim
 * that actually works.
 */
function ghPath(): string {
  if (cachedGhPath === undefined) {
    cachedGhPath = process.env.PI_PR_GUARD_GH ?? "gh";
  }
  return cachedGhPath;
}

/** Default gh runner: execFile with a timeout, no shell. */
export const defaultRunGh: GhRunner = (args, cwd) =>
  new Promise<GhResult>((resolve) => {
    execFile(
      ghPath(),
      args,
      { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" ? error.code : null;
          resolve({ ok: false, code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error.message) });
        } else {
          resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        }
      },
    );
  });

// ---------------------------------------------------------------------------
// Resolution + fetching
// ---------------------------------------------------------------------------

interface ResolvedPr {
  owner: string;
  repo: string;
  number: number;
}

function parseRepoOverride(s: string): { owner: string; repo: string } | null {
  const parts = s.split("/").filter((p) => p.length > 0);
  if (parts.length === 2) return { owner: parts[0], repo: parts[1] };
  if (parts.length === 3) return { owner: parts[1], repo: parts[2] };
  return null;
}

async function resolveViaPrView(target: MergeTarget, runGh: GhRunner): Promise<ResolvedPr | { error: string }> {
  const args = ["pr", "view"];
  if (target.selector !== undefined) args.push(target.selector);
  args.push("--json", "number,url");
  if (target.repoOverride) args.push("-R", target.repoOverride);
  const res = await runGh(args, target.cwd);
  if (!res.ok) {
    return { error: `gh pr view failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
  }
  let data: { number?: unknown; url?: unknown };
  try {
    data = JSON.parse(res.stdout) as { number?: unknown; url?: unknown };
  } catch {
    return { error: "gh pr view returned non-JSON output" };
  }
  const number = Number(data.number);
  const url = typeof data.url === "string" ? data.url : "";
  const parsed = parsePrUrl(url);
  if (!Number.isInteger(number) || number <= 0 || !parsed) {
    return { error: "could not resolve PR number/repo from gh pr view output" };
  }
  return { owner: parsed.owner, repo: parsed.repo, number };
}

const THREADS_PAGE = 100;
const THREADS_MAX_PAGES = 10; // 1000-thread cap, matching @henryqw/pi-pr

export interface SnapshotResult {
  snapshot?: PrSnapshot;
  error?: string;
}

/** Fetch a PR snapshot (fields + rollup + paginated unresolved-thread count). Exported for tests. */
export async function fetchSnapshot(owner: string, repo: string, number: number, runGh: GhRunner): Promise<SnapshotResult> {
  let cursor: string | null = null;
  let unresolved = 0;
  let truncated = false;
  let baseFields: Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated"> | null = null;

  for (let page = 0; page < THREADS_MAX_PAGES; page++) {
    const query =
      "query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
      "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
      "number state isDraft mergeable mergeStateStatus reviewDecision headRefOid url " +
      "statusCheckRollup{state} " +
      `reviewThreads(first:${THREADS_PAGE},after:$cursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}` +
      "}}}";
    const args = [
      "api", "graphql",
      "-f", `query=${query}`,
      "-F", `owner=${owner}`,
      "-F", `repo=${repo}`,
      "-F", `number=${number}`,
    ];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    const res = await runGh(args, undefined);
    if (!res.ok) {
      return { error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
    }
    let data: {
      data?: {
        repository?: {
          pullRequest?: {
            number?: number; state?: string; isDraft?: boolean;
            mergeable?: string | null; mergeStateStatus?: string | null;
            reviewDecision?: string | null; headRefOid?: string | null; url?: string;
            statusCheckRollup?: { state?: string | null } | null;
            reviewThreads?: {
              nodes?: { isResolved?: boolean }[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            } | null;
          } | null;
        } | null;
      };
      errors?: { message?: string }[];
    };
    try {
      data = JSON.parse(res.stdout) as typeof data;
    } catch {
      return { error: "gh api graphql returned non-JSON output" };
    }
    if (data.errors && data.errors.length > 0) {
      return { error: `GitHub GraphQL error: ${(data.errors[0]?.message ?? "unknown").slice(0, 300)}` };
    }
    const pr = data.data?.repository?.pullRequest;
    if (!pr) return { error: "PR not found (null pullRequest)" };
    if (baseFields === null) {
      baseFields = {
        number: Number(pr.number ?? number),
        state: String(pr.state ?? ""),
        isDraft: Boolean(pr.isDraft),
        mergeable: pr.mergeable ?? null,
        mergeStateStatus: pr.mergeStateStatus ?? null,
        reviewDecision: pr.reviewDecision ?? null,
        headRefOid: pr.headRefOid ?? null,
        url: String(pr.url ?? ""),
        rollupState: pr.statusCheckRollup?.state ?? null,
      };
    }
    const threads = pr.reviewThreads;
    const nodes = threads?.nodes ?? [];
    for (const n of nodes) if (n.isResolved === false) unresolved++;
    const pageInfo = threads?.pageInfo;
    if (!pageInfo?.hasNextPage) {
      return { snapshot: { ...baseFields, unresolvedThreads: unresolved, threadsTruncated: false } };
    }
    cursor = pageInfo.endCursor ?? null;
    if (cursor === null) {
      truncated = true;
      break;
    }
  }
  // Exhausted max pages with more threads remaining.
  truncated = true;
  return { snapshot: { ...(baseFields as Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated">), unresolvedThreads: unresolved, threadsTruncated: true } };
}

// ---------------------------------------------------------------------------
// Review-thread inspection and resolution
// ---------------------------------------------------------------------------

/**
 * One review thread, with enough context for the agent to judge whether the
 * concern is actually fixed before resolving it. `id` is the GraphQL node id
 * that `resolveReviewThread` and `addPullRequestReviewThreadReply` take.
 */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: { author: string | null; body: string; createdAt: string | null }[];
}

export interface ThreadListResult {
  threads?: ReviewThread[];
  error?: string;
  /** More threads exist than THREADS_MAX_PAGES * THREADS_PAGE. */
  truncated?: boolean;
}

interface ThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string | null;
  line?: number | null;
  comments?: {
    nodes?: { author?: { login?: string | null } | null; body?: string | null; createdAt?: string | null }[];
  } | null;
}

const THREAD_LIST_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
  `reviewThreads(first:${THREADS_PAGE},after:$cursor){` +
  "nodes{id isResolved isOutdated path line comments(first:3){nodes{author{login} body createdAt}}}" +
  "pageInfo{hasNextPage endCursor}}" +
  "}}}";

const RESOLVE_THREAD_MUTATION =
  "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}";

const REPLY_THREAD_MUTATION =
  "mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id}}}";

const HEAD_OID_QUERY =
  "query($owner:String!,$repo:String!,$number:Int!){" +
  "repository(owner:$owner,name:$repo){pullRequest(number:$number){headRefOid}}}";

const NODE_PR_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequest{number repository{nameWithOwner}}}}";

/** Resolve a PullRequest node id to its repository and number. */
export async function fetchPullRequestById(
  id: string,
  runGh: GhRunner,
): Promise<{ owner?: string; repo?: string; number?: number; error?: string }> {
  const res = await runGh(
    ["api", "graphql", "-f", `query=${NODE_PR_QUERY}`, "-F", `id=${id}`],
    undefined,
  );
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: { node?: { number?: number; repository?: { nameWithOwner?: string } } | null };
    errors?: { message?: string }[];
  };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  const node = data.data?.node;
  const nameWithOwner = node?.repository?.nameWithOwner;
  const number = node?.number;
  if (typeof nameWithOwner !== "string" || typeof number !== "number") {
    return { error: "no pull request has that id" };
  }
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0) return { error: `unexpected repository name "${nameWithOwner}"` };
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}

const THREAD_PR_QUERY =
  "query($id:ID!){node(id:$id){... on PullRequestReviewThread{pullRequest{number repository{nameWithOwner}}}}}";

/**
 * Which pull request a review thread belongs to. A thread id from one PR would
 * otherwise close or answer a conversation on another PR.
 */
export async function threadPullRequest(
  threadId: string,
  runGh: GhRunner,
): Promise<{ owner?: string; repo?: string; number?: number; error?: string }> {
  const res = await runGh(
    ["api", "graphql", "-f", `query=${THREAD_PR_QUERY}`, "-F", `id=${threadId}`],
    undefined,
  );
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: {
      node?: {
        pullRequest?: { number?: number; repository?: { nameWithOwner?: string } };
      } | null;
    };
    errors?: { message?: string }[];
  };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  const pr = data.data?.node?.pullRequest;
  const nameWithOwner = pr?.repository?.nameWithOwner;
  const number = pr?.number;
  if (typeof nameWithOwner !== "string" || typeof number !== "number") {
    return { error: "no review thread has that id" };
  }
  const slash = nameWithOwner.indexOf("/");
  if (slash <= 0) return { error: `unexpected repository name "${nameWithOwner}"` };
  return { owner: nameWithOwner.slice(0, slash), repo: nameWithOwner.slice(slash + 1), number };
}

/** Refuse a thread id that belongs to a different pull request. */
async function checkThreadOwnership(
  threadId: string,
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<string | undefined> {
  const ownerPr = await threadPullRequest(threadId, runGh);
  if (ownerPr.error) {
    return `could not verify that thread ${threadId} belongs to ${owner}/${repo}#${number}: ${ownerPr.error}`;
  }
  // GitHub owner and repository names are case-insensitive.
  if (
    ownerPr.owner?.toLowerCase() !== owner.toLowerCase() ||
    ownerPr.repo?.toLowerCase() !== repo.toLowerCase() ||
    ownerPr.number !== number
  ) {
    return `thread ${threadId} belongs to ${ownerPr.owner}/${ownerPr.repo}#${ownerPr.number}, not ${owner}/${repo}#${number}`;
  }
  return undefined;
}

/** List every review thread on a PR, paginated. Exported for tests. */
export async function fetchReviewThreads(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<ThreadListResult> {
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < THREADS_MAX_PAGES; page++) {
    const args = [
      "api", "graphql",
      "-f", `query=${THREAD_LIST_QUERY}`,
      "-F", `owner=${owner}`,
      "-F", `repo=${repo}`,
      "-F", `number=${number}`,
    ];
    if (cursor !== null) args.push("-f", `cursor=${cursor}`);
    const res = await runGh(args, undefined);
    if (!res.ok) {
      return { error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
    }
    let data: {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: ThreadNode[];
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            } | null;
          } | null;
        } | null;
      };
      errors?: { message?: string }[];
    };
    try {
      data = JSON.parse(res.stdout) as typeof data;
    } catch {
      return { error: "gh api graphql returned non-JSON output" };
    }
    if (data.errors && data.errors.length > 0) {
      return { error: `gh api graphql error: ${data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300)}` };
    }
    const conn = data.data?.repository?.pullRequest?.reviewThreads;
    for (const node of conn?.nodes ?? []) {
      if (typeof node.id !== "string" || node.id.length === 0) continue;
      threads.push({
        id: node.id,
        isResolved: node.isResolved === true,
        isOutdated: node.isOutdated === true,
        path: node.path ?? null,
        line: typeof node.line === "number" ? node.line : null,
        comments: (node.comments?.nodes ?? []).map((c) => ({
          author: c.author?.login ?? null,
          body: typeof c.body === "string" ? c.body : "",
          createdAt: c.createdAt ?? null,
        })),
      });
    }
    const pageInfo = conn?.pageInfo;
    if (!pageInfo?.hasNextPage) return { threads, truncated: false };
    cursor = pageInfo.endCursor ?? null;
    if (cursor === null) return { threads, truncated: true };
  }
  return { threads, truncated: true };
}

export interface GraphqlResult {
  ok: boolean;
  error?: string;
  data?: Record<string, unknown> | null;
}

/** Run a GraphQL mutation whose variables are all strings, passed with `-f`. */
async function runGraphqlMutation(query: string, fields: string[], runGh: GhRunner): Promise<GraphqlResult> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const field of fields) args.push("-f", field);
  const res = await runGh(args, undefined);
  if (!res.ok) {
    return { ok: false, error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: { data?: Record<string, unknown> | null; errors?: { message?: string }[] };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { ok: false, error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { ok: false, error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  return { ok: true, data: data.data ?? null };
}

/** Re-read the PR head commit. Used to detect a head that moved during the check. */
export async function fetchHeadOid(
  owner: string,
  repo: string,
  number: number,
  runGh: GhRunner,
): Promise<{ headRefOid?: string; error?: string }> {
  const args = [
    "api", "graphql",
    "-f", `query=${HEAD_OID_QUERY}`,
    "-F", `owner=${owner}`,
    "-F", `repo=${repo}`,
    "-F", `number=${number}`,
  ];
  const res = await runGh(args, undefined);
  if (!res.ok) {
    return { error: (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300) };
  }
  let data: {
    data?: { repository?: { pullRequest?: { headRefOid?: string | null } | null } | null };
    errors?: { message?: string }[];
  };
  try {
    data = JSON.parse(res.stdout) as typeof data;
  } catch {
    return { error: "gh api graphql returned non-JSON output" };
  }
  if (data.errors && data.errors.length > 0) {
    return { error: data.errors.map((e) => e.message ?? "unknown").join("; ").slice(0, 300) };
  }
  const oid = data.data?.repository?.pullRequest?.headRefOid;
  if (typeof oid !== "string" || oid.length === 0) {
    return { error: "PR not found (null pullRequest)" };
  }
  return { headRefOid: oid };
}

/** Mark one review thread resolved. Fails unless GitHub reports isResolved=true. */
export async function resolveReviewThread(threadId: string, runGh: GhRunner): Promise<GraphqlResult> {
  const result = await runGraphqlMutation(RESOLVE_THREAD_MUTATION, [`threadId=${threadId}`], runGh);
  if (!result.ok) return result;
  const thread = (result.data?.resolveReviewThread as { thread?: { isResolved?: boolean } } | undefined)?.thread;
  if (thread?.isResolved !== true) {
    return { ok: false, error: "resolveReviewThread did not report isResolved=true", data: result.data };
  }
  return result;
}

/** Post a reply on a review thread without resolving it. */
export async function replyToReviewThread(threadId: string, body: string, runGh: GhRunner): Promise<GraphqlResult> {
  return runGraphqlMutation(REPLY_THREAD_MUTATION, [`threadId=${threadId}`, `body=${body}`], runGh);
}

// ---------------------------------------------------------------------------
// pr_review_thread tool
// ---------------------------------------------------------------------------

const PR_REVIEW_THREAD_TOOL = "pr_review_thread";
const LISTED_THREAD_CAP = 25;
const COMMENT_SNIPPET_CAP = 240;

const PrReviewThreadParams = Type.Object({
  action: StringEnum(["list", "resolve", "reply"] as const),
  pr: Type.Optional(
    Type.Union([Type.Number(), Type.String()], {
      description: "PR number, URL, or branch name. Required unless owner+repo+number are all given.",
    }),
  ),
  owner: Type.Optional(Type.String({ description: "Repository owner. Use together with repo and number." })),
  repo: Type.Optional(Type.String({ description: "Repository name. Use together with owner and number." })),
  number: Type.Optional(Type.Number({ description: "PR number. Use together with owner and repo." })),
  repoOverride: Type.Optional(
    Type.String({
      description: "OWNER/REPO or HOST/OWNER/REPO used to resolve `pr`; defaults to the current directory's repository",
    }),
  ),
  threadId: Type.Optional(Type.String({ description: "Review-thread node id from action=list (for resolve/reply)" })),
  threadIds: Type.Optional(
    Type.Array(Type.String(), { description: "Review-thread node ids to resolve (for resolve)" }),
  ),
  body: Type.Optional(Type.String({ description: "Reply text (for reply)" })),
  disposition: Type.Optional(
    StringEnum(["addressed", "non-actionable"] as const, {
      description:
        "Why the thread may be resolved (required for resolve): \"addressed\" = the requested fix is in the branch, " +
        "\"non-actionable\" = the comment needs no change (a reason is then required)",
    }),
  ),
  reason: Type.Optional(
    Type.String({ description: "Why the thread is being resolved (required when disposition is non-actionable)" }),
  ),
});

/** Render unresolved threads for the model, with the ids resolve/reply need. */
export function formatUnresolvedThreads(threads: ReviewThread[], truncated: boolean): string {
  const unresolved = threads.filter((t) => !t.isResolved);
  if (unresolved.length === 0) {
    return truncated
      ? "No unresolved review threads (thread listing was truncated; some threads may be missing)."
      : "No unresolved review threads.";
  }
  const lines = [
    `${unresolved.length} unresolved review thread(s)${truncated ? " (listing truncated)" : ""}:`,
  ];
  for (const t of unresolved.slice(0, LISTED_THREAD_CAP)) {
    const where = t.path === null ? "(no path)" : `${t.path}${t.line === null ? "" : `:${t.line}`}`;
    const first = t.comments[0];
    const who = first?.author ? `@${first.author}` : "unknown author";
    const snippet = first ? first.body.replace(/\s+/g, " ").trim().slice(0, COMMENT_SNIPPET_CAP) : "(no comment)";
    lines.push(`- ${t.id} | ${where}${t.isOutdated ? " | outdated" : ""} | ${who}: ${snippet}`);
  }
  if (unresolved.length > LISTED_THREAD_CAP) {
    lines.push(`... and ${unresolved.length - LISTED_THREAD_CAP} more (not listed)`);
  }
  return lines.join("\n");
}

/** Resolve a tool call's PR selector to owner/repo/number. */
async function resolveToolPr(
  params: { pr?: number | string; owner?: string; repo?: string; number?: number; repoOverride?: string },
  cwd: string,
  runGh: GhRunner,
): Promise<ResolvedPr | { error: string }> {
  if (params.owner && params.repo && typeof params.number === "number") {
    return { owner: params.owner, repo: params.repo, number: params.number };
  }
  const selector = params.pr !== undefined ? String(params.pr) : typeof params.number === "number" ? String(params.number) : undefined;
  if (selector === undefined) {
    return { error: "provide `pr` (number, URL, or branch) or owner+repo+number" };
  }
  return resolveViaPrView(
    { selector, repoOverride: params.repoOverride, cwd, label: PR_REVIEW_THREAD_TOOL },
    runGh,
  );
}

function textResult(text: string, details: unknown, isError = false) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

/**
 * Resolve a target to owner/repo/number, then fetch and evaluate. */
export async function checkMergeTarget(
  target: MergeTarget,
  runGh: GhRunner,
): Promise<MergeVerdict & { error?: string; headRefOid?: string }> {
  if (target.admin) {
    return { allow: false, reasons: ["`gh pr merge --admin` bypasses branch protection and merge requirements"], error: "admin" };
  }
  if (target.unverifiable) {
    return {
      allow: false,
      reasons: [
        `this merge route cannot be verified: ${target.unverifiable}; use \`gh pr merge <n>\` or the GitHub UI so the guard can check it`,
      ],
      error: "unverifiable",
    };
  }
  if (target.graphqlIncomplete) {
    return {
      allow: false,
      reasons: ["GraphQL mergePullRequest detected but owner/repo/number could not be resolved statically; use `gh pr merge <n>` so the guard can verify it"],
      error: "graphql-incomplete",
    };
  }
  if (target.unresolvedCwd && !target.owner && target.repoOverride === undefined) {
    return { allow: false, reasons: ["could not resolve the working directory for this merge; run it from the repo root"], error: "cwd" };
  }

  let resolved: ResolvedPr | { error: string };
  if (target.owner && target.repoName && target.number !== undefined) {
    resolved = { owner: target.owner, repo: target.repoName, number: target.number };
  } else if (target.number !== undefined && target.repoOverride) {
    const ro = parseRepoOverride(target.repoOverride);
    if (!ro) return { allow: false, reasons: [`could not parse repo override "${target.repoOverride}"`], error: "repo" };
    resolved = { owner: ro.owner, repo: ro.repo, number: target.number };
  } else {
    resolved = await resolveViaPrView(target, runGh);
  }
  if ("error" in resolved) {
    return { allow: false, reasons: [`could not resolve the pull request: ${resolved.error}`], error: "resolve" };
  }

  const fetched = await fetchSnapshot(resolved.owner, resolved.repo, resolved.number, runGh);
  if (fetched.error || !fetched.snapshot) {
    return { allow: false, reasons: [`could not verify merge criteria: ${fetched.error ?? "unknown"}`], error: "fetch" };
  }
  const snapshot = fetched.snapshot;

  // A PR that lives on another host is read through that host but pinned
  // against this one; refuse it rather than trust a cross-host comparison.
  const url = parsePrUrl(snapshot.url);
  if (url && !DEFAULT_HOSTS.has(url.host.toLowerCase())) {
    return {
      allow: false,
      reasons: [
        `the pull request lives on a non-github.com host (${url.host}); the guard only pins github.com merges, so merge this one via the GitHub UI`,
      ],
      error: "host",
      headRefOid: snapshot.headRefOid ?? undefined,
    };
  }

  // A pin the caller already passed either matches the head we just validated
  // (nothing to add) or disagrees with it (the caller is merging a head this
  // check did not see).
  if (target.matchHeadCommit !== undefined && snapshot.headRefOid) {
    if (!sameCommit(target.matchHeadCommit, snapshot.headRefOid)) {
      return {
        allow: false,
        reasons: [
          `the merge is pinned to ${target.matchHeadCommit}, but the current head is ${snapshot.headRefOid}; drop --match-head-commit and let the guard pin the head it validated`,
        ],
        error: "pin-mismatch",
        headRefOid: snapshot.headRefOid,
      };
    }
  }

  // mergePullRequest merges the node named by pullRequestId, which need not be
  // the PR the owner/repo/number variables describe. Resolve the id and refuse
  // a merge whose mutation targets a different pull request.
  if (target.pullRequestId) {
    const idPr = await fetchPullRequestById(target.pullRequestId, runGh);
    if (idPr.error) {
      return {
        allow: false,
        reasons: [`could not verify that pullRequestId ${target.pullRequestId} is PR #${snapshot.number}: ${idPr.error}`],
        error: "pull-request-id",
        headRefOid: snapshot.headRefOid ?? undefined,
      };
    }
    if (idPr.owner !== resolved.owner || idPr.repo !== resolved.repo || idPr.number !== resolved.number) {
      return {
        allow: false,
        reasons: [
          `the mutation targets ${idPr.owner}/${idPr.repo}#${idPr.number} via pullRequestId, not ${resolved.owner}/${resolved.repo}#${resolved.number}`,
        ],
        error: "pull-request-id",
        headRefOid: snapshot.headRefOid ?? undefined,
      };
    }
  }

  const verdict = evaluateMerge(snapshot);
  if (!verdict.allow) {
    return { ...verdict, headRefOid: snapshot.headRefOid ?? undefined };
  }

  // The head can move between the snapshot and the merge. Re-read it now and
  // refuse to allow a merge whose head is no longer the one we validated.
  const head = await fetchHeadOid(resolved.owner, resolved.repo, resolved.number, runGh);
  if (head.error) {
    return {
      allow: false,
      reasons: [`could not re-check the PR head commit: ${head.error}`],
      error: "head",
    };
  }
  const headRefOid = snapshot.headRefOid ?? head.headRefOid ?? undefined;
  if (snapshot.headRefOid && head.headRefOid && head.headRefOid !== snapshot.headRefOid) {
    return {
      allow: false,
      reasons: [
        `the PR head moved during the check (validated ${snapshot.headRefOid.slice(0, 12)}, now ${head.headRefOid.slice(0, 12)}); re-check the merge criteria`,
      ],
      error: "head-moved",
    };
  }
  return { ...verdict, headRefOid };
}

// ---------------------------------------------------------------------------
// Extension entrypoint
// ---------------------------------------------------------------------------

export default function prMergeGuard(pi: ExtensionAPI, runGh: GhRunner = defaultRunGh) {
  pi.registerTool({
    name: PR_REVIEW_THREAD_TOOL,
    label: "PR review threads",
    description:
      "Inspect and close review threads on a pull request. The merge guard refuses `gh pr merge` while any " +
      "review thread is unresolved, so use this to see those threads and to close the ones whose concern is " +
      "already fixed. action=list returns unresolved threads with the node id, path:line, outdated flag, and " +
      "opening comment - read the code first and only resolve a thread when the fix is actually in the branch. " +
      "action=resolve marks thread ids resolved; action=reply posts a reply without resolving. Identify the PR " +
      "with `pr` (number, URL, or branch) or with owner+repo+number.",
    parameters: PrReviewThreadParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const resolved = await resolveToolPr(params, ctx.cwd, runGh);
      if ("error" in resolved) return textResult(resolved.error, { ok: false }, true);
      const { owner, repo, number } = resolved;

      if (params.action === "list") {
        const listed = await fetchReviewThreads(owner, repo, number, runGh);
        if (listed.error) return textResult(listed.error, { ok: false }, true);
        const unresolved = (listed.threads ?? []).filter((t) => !t.isResolved);
        return textResult(formatUnresolvedThreads(listed.threads ?? [], listed.truncated === true), {
          ok: true,
          owner,
          repo,
          number,
          unresolved: unresolved.length,
          truncated: listed.truncated === true,
        });
      }

      if (params.action === "resolve") {
        const ids = [...(params.threadIds ?? []), ...(params.threadId ? [params.threadId] : [])];
        if (ids.length === 0) {
          return textResult("action=resolve needs threadId or threadIds (node ids from action=list)", { ok: false }, true);
        }
        if (!params.disposition) {
          return textResult(
            "action=resolve needs a disposition: \"addressed\" when the requested fix is in the branch, " +
              "\"non-actionable\" when the comment does not need a change (and then a reason explaining why)",
            { ok: false },
            true,
          );
        }
        if (params.disposition === "non-actionable" && !params.reason?.trim()) {
          return textResult(
            "disposition \"non-actionable\" needs a reason: state why the comment does not require a change",
            { ok: false },
            true,
          );
        }
        const results: { id: string; ok: boolean; error?: string }[] = [];
        for (const id of ids) {
          const foreign = await checkThreadOwnership(id, owner, repo, number, runGh);
          if (foreign) {
            results.push({ id, ok: false, error: foreign });
            continue;
          }
          const r = await resolveReviewThread(id, runGh);
          results.push({ id, ok: r.ok, error: r.error });
        }
        const failed = results.filter((r) => !r.ok);
        const disposition = params.disposition;
        if (failed.length > 0) {
          return textResult(
            `Resolved ${results.length - failed.length}/${results.length} thread(s) as ${disposition}; ${failed.length} failed: ` +
              failed.map((f) => `${f.id}: ${f.error}`).join("; "),
            { ok: false, results, disposition },
            true,
          );
        }
        const note = params.reason?.trim() ? ` (${params.reason.trim()})` : "";
        return textResult(`Resolved ${results.length} review thread(s) as ${disposition}${note}.`, {
          ok: true,
          results,
          disposition,
        });
      }

      // reply
      if (!params.threadId) return textResult("action=reply needs threadId (node id from action=list)", { ok: false }, true);
      if (!params.body || !params.body.trim()) return textResult("action=reply needs a non-empty body", { ok: false }, true);
      const foreign = await checkThreadOwnership(params.threadId, owner, repo, number, runGh);
      if (foreign) return textResult(foreign, { ok: false }, true);
      const replied = await replyToReviewThread(params.threadId, params.body, runGh);
      if (!replied.ok) return textResult(`Reply failed: ${replied.error ?? "unknown"}`, { ok: false }, true);
      return textResult(`Replied on review thread ${params.threadId}.`, { ok: true, threadId: params.threadId });
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command || !command.trim()) return;

    const sites = findMergeSites(command, ctx.cwd);
    if (sites.length === 0) return;

    const failures: string[] = [];
    const heads: string[] = [];
    for (const site of sites) {
      const verdict = await checkMergeTarget(site, runGh);
      if (verdict.allow) {
        if (verdict.headRefOid) heads.push(verdict.headRefOid);
        continue;
      }
      const detail = verdict.reasons.length > 0 ? verdict.reasons.join("; ") : "merge criteria not met";
      const headNote = verdict.headRefOid ? ` (validated head ${verdict.headRefOid})` : "";
      failures.push(`${site.label}${headNote}: ${detail}`);
    }
    if (failures.length > 0) {
      return {
        block: true,
        reason:
          `PR merge blocked by pr-merge-guard. ${failures.join(" | ")}. ` +
          "Use the pr_review_thread tool to inspect and resolve review threads; fix CI/conflicts separately, or merge via the GitHub UI if you have the authority.",
      };
    }

    // Pin the merge to the exact head we validated. GitHub then refuses the
    // merge itself if the PR moved between this check and the merge. An API
    // route cannot carry the pin, so it is refused rather than merged on a
    // stale check; so is a command that merges more than one PR.
    if (sites.some((site) => site.route !== "pr-merge")) {
      return {
        block: true,
        reason:
          `PR merge blocked by pr-merge-guard (validated head ${heads[0] ?? "unknown"}): this route cannot be pinned to the ` +
          "validated head, so the PR could move between the check and the merge. Use `gh pr merge <n>` or the GitHub UI.",
      };
    }
    if (heads.length !== 1) {
      return {
        block: true,
        reason:
          "PR merge blocked by pr-merge-guard. This command merges more than one pull request, so a single " +
          "validated head cannot be pinned; merge them one at a time with `gh pr merge <n>`.",
      };
    }
    // checkMergeTarget already refused a pin that disagrees with the head, so
    // a pin that survives is the one we would have written ourselves.
    if (sites[0].matchHeadCommit !== undefined) return;
    const pinned = injectMatchHeadCommit(command, heads[0]);
    if (pinned === null) {
      return {
        block: true,
        reason:
          `PR merge blocked by pr-merge-guard (validated head ${heads[0]}): this route cannot be pinned to the ` +
          "validated head, so the PR could move between the check and the merge. Use `gh pr merge <n>` or the GitHub UI.",
      };
    }
    event.input.command = pinned;
  });

  // A missing gh silently disables every check, so say so once instead of
  // blocking each merge with no explanation of why.
  pi.on("session_start", async (_event, ctx) => {
    const probe = await runGh(["--version"], undefined);
    if (probe.ok) return;
    const message =
      "pr-merge-guard: gh CLI not found (" +
      (probe.stderr || probe.stdout || `exit ${probe.code}`).trim().slice(0, 200) +
      "); every PR merge will be blocked until it is on PATH or PI_PR_GUARD_GH points at it.";
    try {
      const ui = (ctx as { ui?: { setStatus?: (key: string, text: string) => void } }).ui;
      ui?.setStatus?.("pr-merge-guard", message);
    } catch {
      // Status reporting must never affect the guard.
    }
  });
}
