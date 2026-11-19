/**
 * Repo gates: deterministic enforcement of the project's size and divergence
 * rules, run inside Pi so they apply to every workspace.
 *
 * These replace the per-repo `lefthook.yml` pre-commit/pre-push hooks that
 * ran `scripts/check-file-tokens.mjs`, `check-pr-size.mjs` and
 * `check-divergence.mjs` (both retired). Those hooks only fired in the one
 * repository that carried them; a Pi extension runs wherever the agent runs,
 * so the rule follows the agent instead of the checkout.
 *
 * Three policies, each a pure function of git output so it can be tested
 * without a Pi session:
 *
 *   - File size (pre-commit): a staged file over 5000 tokens (bytes/4) is
 *     blocked when it is new or grew past a small legacy tolerance; a file
 *     already over the limit at HEAD that did not grow is only warned
 *     (ratchet). Lockfiles, snapshots and node_modules are never measured.
 *   - PR size (pre-push): a push whose merge-base diff exceeds 800 changed
 *     lines or 20 files is blocked; within 80% of the budget it warns.
 *   - Divergence (pre-push): a push that would conflict with its base is
 *     blocked; one that is merely behind but merges cleanly warns.
 *
 * Every git call goes through the injected `GitRunner`, which the extension
 * binds to a specific working directory and the command's own git globals.
 * Nothing here shells out directly, so tests can drive it with a fake.
 */

/** Minimal git result shape. `runGitIn`'s `BoundedExecResult` satisfies it. */
export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `git <args>` in the bound repository. Rejects never; failure is a non-zero code. */
export type GitRunner = (args: string[]) => Promise<GitResult>;

async function git(runGit: GitRunner, args: string[], allowFailure = false): Promise<string | null> {
  const result = await runGit(args);
  if (result.code !== 0) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

// ---------------------------------------------------------------------------
// File size (pre-commit)
// ---------------------------------------------------------------------------

export interface FileSizeConfig {
  maxTokens: number;
  warnTokens: number;
  bytesPerToken: number;
  legacyGrowthToleranceBytes: number;
  skip: string[];
  allowlist: Record<string, string>;
}

export const DEFAULT_FILE_SIZE_CONFIG: FileSizeConfig = {
  maxTokens: 5000,
  warnTokens: 4000,
  bytesPerToken: 4,
  legacyGrowthToleranceBytes: 512,
  // Machine-generated or dependency-locked files are not the target of the
  // rule: their size is not something a human should split.
  skip: [
    "**/package-lock.json",
    "**/bun.lock",
    "**/bun.lockb",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/*.snap",
    "**/node_modules/**",
  ],
  // Empty by default: a repo opts in per path with a reason. No in-file
  // pragmas — a file must never exempt itself.
  allowlist: {},
};

/**
 * Resolve a config override (from `.pi/repo-gates.json`) over the defaults.
 * Unknown keys are ignored; only known numeric/string/array/object fields are
 * read, so a malformed file degrades to defaults rather than crashing the gate.
 */
export function resolveFileSizeConfig(raw: unknown): FileSizeConfig {
  const base = DEFAULT_FILE_SIZE_CONFIG;
  if (!raw || typeof raw !== "object") return { ...base };
  const r = raw as Record<string, unknown>;
  const num = (key: keyof FileSizeConfig, fallback: number): number => {
    const v = r[key];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const strArr = (key: keyof FileSizeConfig, fallback: string[]): string[] =>
    Array.isArray(r[key]) ? (r[key] as unknown[]).filter((x): x is string => typeof x === "string") : fallback;
  const allow = r.allowlist;
  const allowlist: Record<string, string> = {};
  if (allow && typeof allow === "object") {
    for (const [k, v] of Object.entries(allow as Record<string, unknown>)) {
      if (typeof v === "string") allowlist[k] = v;
    }
  }
  return {
    maxTokens: num("maxTokens", base.maxTokens),
    warnTokens: num("warnTokens", base.warnTokens),
    bytesPerToken: num("bytesPerToken", base.bytesPerToken),
    legacyGrowthToleranceBytes: num("legacyGrowthToleranceBytes", base.legacyGrowthToleranceBytes),
    skip: strArr("skip", base.skip),
    allowlist: Object.keys(allowlist).length > 0 ? allowlist : base.allowlist,
  };
}

/**
 * Glob-ish matcher: supports `**`, `*` and literal segments.
 *
 * A trailing-slash doublestar must match ZERO or more directories, so a
 * pattern like "** then slash then bun.lock" matches a lockfile at the repo
 * root as well as one nested deep. A naive `**` → `.*` rewrite produces a
 * regex that requires a `/` and silently misses every root-level file — the
 * exact files the skip list exists for.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0001") // **/ placeholder (zero+ directories)
    .replace(/\*\*/g, "\u0002") // ** placeholder (any chars, crosses /)
    .replace(/\*/g, "[^/]*") // single * (one segment)
    .replace(/\u0001/g, "(?:.*/)?")
    .replace(/\u0002/g, ".*");
  return new RegExp(`^${escaped}$`).test(path);
}

export function tokensFor(bytes: number, bytesPerToken: number): number {
  return Math.ceil(bytes / bytesPerToken);
}

export const FILE_SPLIT_INSTRUCTIONS = [
  "How to split this file:",
  "  1. Group by RESPONSIBILITY, not by line count. One module, one reason to change.",
  "  2. Name the parts for what they DO. No part1.ts / part2.ts / utils2.ts / file3.ts.",
  "  3. Move code, do not rewrite it. Preserve behaviour exactly; change nothing but location.",
  "  4. Keep the public surface. Export the new modules and update the import sites.",
  "  5. Do NOT delete comments, squash code onto one line, or minify to fit the limit.",
  "  6. Do not delete tests to make the source fit. The limit is on source files.",
].join("\n");

export interface FileSizeBlocked {
  path: string;
  tokens: number;
  size: number;
  before: number | null;
  isNew: boolean;
}

export interface FileSizeWarned {
  path: string;
  tokens: number;
  reason: string;
}

export interface FileSizeVerdict {
  blocked: FileSizeBlocked[];
  warned: FileSizeWarned[];
}

/** Staged paths, added/copied/modified/renamed only. Deletions have no blob. */
async function stagedPaths(runGit: GitRunner): Promise<string[]> {
  const out = (await git(runGit, ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"])) ?? "";
  return out.split("\0").filter((entry) => entry.length > 0);
}

/** Staged paths git considers binary (numstat reports "-" for both columns). */
async function binaryPaths(runGit: GitRunner): Promise<Set<string>> {
  const out = await git(runGit, ["diff", "--cached", "--numstat", "-z"], true);
  if (out === null) return new Set();
  const binaries = new Set<string>();
  for (const record of out.split("\0")) {
    if (!record) continue;
    const parts = record.split("\t");
    if (parts.length < 3) continue;
    if (parts[0] === "-" || parts[1] === "-") binaries.add(parts.slice(2).join("\t"));
  }
  return binaries;
}

async function blobSize(runGit: GitRunner, ref: string): Promise<number | null> {
  const out = await git(runGit, ["cat-file", "-s", ref], true);
  if (out === null) return null;
  const size = Number.parseInt(out.trim(), 10);
  return Number.isFinite(size) ? size : null;
}

export async function checkFileSize(runGit: GitRunner, config: FileSizeConfig): Promise<FileSizeVerdict> {
  const binaries = await binaryPaths(runGit);
  const maxBytes = config.maxTokens * config.bytesPerToken;
  const warnBytes = config.warnTokens * config.bytesPerToken;

  const blocked: FileSizeBlocked[] = [];
  const warned: FileSizeWarned[] = [];

  for (const path of await stagedPaths(runGit)) {
    if (config.skip.some((pattern) => matchesGlob(pattern, path))) continue;
    if (binaries.has(path)) continue;

    const size = await blobSize(runGit, `:${path}`);
    if (size === null) continue; // Not a blob in the index (e.g. a submodule link).

    const allowReason = config.allowlist[path];
    const overLimit = size > maxBytes;
    const tokens = tokensFor(size, config.bytesPerToken);

    if (!overLimit) {
      if (size > warnBytes && !allowReason) {
        warned.push({ path, tokens, reason: "approaching the limit" });
      }
      continue;
    }

    if (allowReason) {
      warned.push({ path, tokens, reason: `allowlisted: ${allowReason}` });
      continue;
    }

    const before = await blobSize(runGit, `HEAD:${path}`);
    const isNew = before === null;
    const grew = before !== null && size > before + config.legacyGrowthToleranceBytes;

    if (isNew || grew) {
      blocked.push({ path, tokens, size, before, isNew });
    } else if (before !== null && size > before) {
      // Legacy oversize file nudged up within the tolerance: allowed, but it is
      // moving away from the limit, so say so.
      warned.push({ path, tokens, reason: "legacy file grew within tolerance" });
    }
  }

  return { blocked, warned };
}

// ---------------------------------------------------------------------------
// Base resolution (shared by PR size and divergence)
// ---------------------------------------------------------------------------

const BASE_CANDIDATES = ["origin/main", "origin/master", "main", "master"] as const;

async function isCommit(runGit: GitRunner, ref: string): Promise<boolean> {
  return (await git(runGit, ["rev-parse", "--verify", `${ref}^{commit}`], true)) !== null;
}

/**
 * Resolve the base branch a push is measured against. First match wins:
 *   1. `envBase` (PI_PR_SIZE_BASE / PI_PUSH_BASE) — explicit override.
 *   2. `branch.<name>.piPrBase` git config for the current branch.
 *   3. `origin/HEAD`.
 *   4. origin/main, origin/master, main, master.
 */
export async function resolveBase(runGit: GitRunner, envBase?: string): Promise<string | null> {
  const fromEnv = envBase?.trim();
  if (fromEnv && (await isCommit(runGit, fromEnv))) return fromEnv;

  const branch = (await git(runGit, ["symbolic-ref", "--quiet", "--short", "HEAD"], true))?.trim();
  if (branch) {
    const configured = (await git(runGit, ["config", "--get", `branch.${branch}.piPrBase`], true))?.trim();
    if (configured && (await isCommit(runGit, configured))) return configured;
  }

  const originHead = (await git(runGit, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], true))?.trim();
  if (originHead && (await isCommit(runGit, originHead))) return originHead;

  for (const candidate of BASE_CANDIDATES) {
    if (await isCommit(runGit, candidate)) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// PR size (pre-push)
// ---------------------------------------------------------------------------

export const MAX_CHANGED_LINES = 800;
export const MAX_CHANGED_FILES = 20;
export const WARN_RATIO = 0.8;

export const SPLIT_INSTRUCTIONS = [
  "How to split this change:",
  "  1. Split by RESPONSIBILITY, not by line count. Each commit one reason to change.",
  "  2. Name the parts for what they DO. No part1.ts / part2.ts / utils2.ts.",
  "  3. Move code, do not rewrite it. Preserve behaviour exactly.",
  "  4. Update the import sites and keep the public surface intact.",
  "  5. If the change is genuinely one thing, say so in the PR body — that is",
  "     the split assessment AGENTS.md asks for, and it is a valid answer.",
].join("\n");

export interface PrSizeVerdict {
  status: "ok" | "warn" | "block";
  base: string | null;
  lines: number;
  files: number;
  reasons: string[];
}

export async function checkPrSize(runGit: GitRunner, envBase?: string): Promise<PrSizeVerdict> {
  const none: PrSizeVerdict = { status: "ok", base: null, lines: 0, files: 0, reasons: [] };
  const base = await resolveBase(runGit, envBase);
  if (!base) return none;

  const mergeBase = (await git(runGit, ["merge-base", base, "HEAD"], true))?.trim();
  if (!mergeBase) return none;

  const numstat = (await git(runGit, ["diff", "--numstat", `${mergeBase}...HEAD`])) ?? "";
  const nameOnly = (await git(runGit, ["diff", "--name-only", `${mergeBase}...HEAD`])) ?? "";

  let lines = 0;
  let files = 0;
  for (const row of numstat.split("\n")) {
    if (!row) continue;
    const [added, deleted] = row.split("\t");
    if (added === "-" || deleted === "-") {
      files += 1; // binary file: one file, no line count
      continue;
    }
    lines += (Number.parseInt(added, 10) || 0) + (Number.parseInt(deleted, 10) || 0);
    files += 1;
  }

  const changedFiles = nameOnly.split("\n").filter((line) => line.length > 0).length;
  if (changedFiles > files) files = changedFiles;

  if (lines <= MAX_CHANGED_LINES * WARN_RATIO && files <= MAX_CHANGED_FILES * WARN_RATIO) {
    return { status: "ok", base, lines, files, reasons: [] };
  }

  if (lines <= MAX_CHANGED_LINES && files <= MAX_CHANGED_FILES) {
    return { status: "warn", base, lines, files, reasons: [] };
  }

  const reasons: string[] = [];
  if (lines > MAX_CHANGED_LINES) reasons.push(`${lines} changed lines (budget ${MAX_CHANGED_LINES})`);
  if (files > MAX_CHANGED_FILES) reasons.push(`${files} changed files (budget ${MAX_CHANGED_FILES})`);
  return { status: "block", base, lines, files, reasons };
}

// ---------------------------------------------------------------------------
// Divergence (pre-push)
// ---------------------------------------------------------------------------

export interface DivergenceVerdict {
  status: "ok" | "warn" | "block";
  base: string | null;
  behind: number;
  conflicts: string[];
}

export async function checkDivergence(runGit: GitRunner, envBase?: string): Promise<DivergenceVerdict> {
  const none: DivergenceVerdict = { status: "ok", base: null, behind: 0, conflicts: [] };
  const base = await resolveBase(runGit, envBase);
  if (!base) return none;

  const baseCommit = (await git(runGit, ["rev-parse", `${base}^{commit}`], true))?.trim();
  if (!baseCommit) return none;

  const behind = Number.parseInt(
    (await git(runGit, ["rev-list", "--count", `HEAD..${base}`], true))?.trim() ?? "0",
    10,
  ) || 0;

  // merge-tree computes the merge without touching the worktree. Exit 1 means
  // conflicts; the output names them. Any other failure (old git, unusable
  // repo) means the gate cannot prove a conflict, so it must not block.
  const merge = await runGit(["merge-tree", "--write-tree", baseCommit, "HEAD"]);
  if (merge.code === 1) {
    const info = merge.stdout + merge.stderr;
    const conflicts = info
      .split("\n")
      .filter((line) => line.includes("CONFLICT"))
      .slice(0, 20);
    return { status: "block", base, behind, conflicts };
  }
  if (merge.code !== 0) {
    // merge-tree unavailable: skip the conflict check rather than guess.
    return behind > 0 ? { status: "warn", base, behind, conflicts: [] } : none;
  }

  if (behind > 0) return { status: "warn", base, behind, conflicts: [] };
  return { status: "ok", base, behind: 0, conflicts: [] };
}
