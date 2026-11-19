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
 *   - PR size (pre-push): a push whose merge-base diff exceeds 1,000 changed
 *     lines or 20 files is blocked; 501+ lines or 16+ files warns, with
 *     stronger wording past 800 lines. Generated paths (lockfiles, snapshots,
 *     node_modules) never count toward the budget. A documented
 *     PI_PR_SIZE_EXCEPTION downgrades a block to a warning.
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

/** Staged file plus the path it was renamed/copied from, if any. */
interface StagedFile {
  path: string;
  from: string | null;
}

/**
 * Staged files, added/copied/modified/renamed only. Deletions have no blob.
 * Renames carry their source path so the size check compares against the old
 * blob instead of mistaking the destination for a new file.
 */
async function stagedFiles(runGit: GitRunner): Promise<StagedFile[]> {
  const out =
    (await git(runGit, ["diff", "--cached", "--name-status", "-z", "--diff-filter=ACMR", "-M"])) ?? "";
  const fields = out.split("\0").filter((entry) => entry.length > 0);
  const files: StagedFile[] = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i];
    if (status.startsWith("R") || status.startsWith("C")) {
      // `R100\0old\0new\0` — the new path is what the index holds.
      files.push({ path: fields[i + 2] ?? "", from: fields[i + 1] ?? null });
      i += 2;
      continue;
    }
    files.push({ path: fields[i + 1] ?? "", from: null });
    i += 1;
  }
  return files.filter((file) => file.path.length > 0);
}

/** Staged paths git considers binary (numstat reports "-" for both columns). */
async function binaryPaths(runGit: GitRunner): Promise<Set<string>> {
  const out = await git(runGit, ["diff", "--cached", "--numstat", "-z", "-M"], true);
  if (out === null) return new Set();
  const fields = out.split("\0");
  const binaries = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const parts = field.split("\t");
    if (parts.length < 2) continue;
    const binary = parts[0] === "-" || parts[1] === "-";
    if (parts.length >= 3 && parts[2] === "") {
      // Rename/copy: `add\tdel\t` with the two paths as separate NUL fields.
      const newPath = fields[i + 2];
      i += 2;
      if (binary && newPath) binaries.add(newPath);
      continue;
    }
    if (parts.length >= 3 && binary) binaries.add(parts.slice(2).join("\t"));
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

  for (const file of await stagedFiles(runGit)) {
    const path = file.path;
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

    // A rename is judged against the blob it came from, not treated as new.
    const before = await blobSize(runGit, `HEAD:${file.from ?? path}`);
    const isNew = before === null;
    // The tolerance only relaxes files already over the limit at HEAD. A file
    // that was under it must not cross the limit on tolerance alone.
    const legacy = before !== null && before > maxBytes;
    const crossed = before !== null && before <= maxBytes && size > maxBytes;
    const grew = legacy && size > before + config.legacyGrowthToleranceBytes;

    if (isNew || crossed || grew) {
      blocked.push({ path, tokens, size, before, isNew });
    } else if (legacy && size > before) {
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

export const MAX_CHANGED_LINES = 1000;
export const MAX_CHANGED_FILES = 20;
/** Warn tiers (policy: target ≤300, 301–500 normal, 501–800 review scope,
 *  801–1000 actively split, >1000 blocked). */
export const WARN_CHANGED_LINES = 500;
export const SPLIT_CHANGED_LINES = 800;
export const WARN_CHANGED_FILES = 16;

/** Paths excluded from the PR-size budget: the same machine-generated set the
 *  file-size gate never measures. Their size is not a review concern. */
export const PR_SIZE_SKIP = DEFAULT_FILE_SIZE_CONFIG.skip;

export const SPLIT_INSTRUCTIONS = [
  "PR size policy (changed lines vs base; target ≤300, 301–500 normal,",
  "501–800 review scope, 801–1000 actively split, >1000 blocked):",
  "  1. Split by RESPONSIBILITY and logical boundaries, never by line count.",
  "     Each commit or PR gets one clear reason to change.",
  "  2. Name the parts for what they DO. No part1.ts / part2.ts / utils2.ts.",
  "  3. Prefer independently functional, testable changes; sequence dependent",
  "     ones when necessary.",
  "  4. Separate unrelated refactoring from feature implementation.",
  "  5. When moving code, move it — do not rewrite it. Preserve behaviour and",
  "     the public surface unless an API change is intentional.",
  "  6. Update imports, callers and tests so each commit stays coherent.",
  "  7. Generated files (lockfiles, snapshots) are already excluded from the",
  "     budget; do not count them by hand.",
  "  8. If the change is genuinely one thing, document why in the PR body —",
  "     that is the split assessment, and it is a valid answer.",
  "  9. If the block is wrong for this push, re-run the push with",
  "     PI_PR_SIZE_EXCEPTION=\"<justification>\" prefixed to the command —",
  "     the reason is recorded in the transcript. Never weaken the check",
  "     or use --no-verify to pass.",
].join("\n");

export interface PrSizeVerdict {
  status: "ok" | "warn" | "block";
  base: string | null;
  lines: number;
  files: number;
  /** Lines/files excluded as generated (lockfiles, snapshots, node_modules). */
  excludedLines: number;
  excludedFiles: number;
  reasons: string[];
}

export async function checkPrSize(
  runGit: GitRunner,
  envBase?: string,
  exceptionReason?: string,
  sourceRef = "HEAD",
): Promise<PrSizeVerdict> {
  const none: PrSizeVerdict = { status: "ok", base: null, lines: 0, files: 0, excludedLines: 0, excludedFiles: 0, reasons: [] };
  const base = await resolveBase(runGit, envBase);
  if (!base) return none;

  const mergeBase = (await git(runGit, ["merge-base", base, sourceRef], true))?.trim();
  if (!mergeBase) return none;

  const numstat = (await git(runGit, ["diff", "--numstat", `${mergeBase}...${sourceRef}`])) ?? "";
  const nameOnly = (await git(runGit, ["diff", "--name-only", `${mergeBase}...${sourceRef}`])) ?? "";

  const skipped = (path: string): boolean =>
    PR_SIZE_SKIP.some((pattern) => matchesGlob(pattern, path));

  let lines = 0;
  let files = 0;
  let excludedLines = 0;
  let excludedFiles = 0;
  for (const row of numstat.split("\n")) {
    if (!row) continue;
    const parts = row.split("\t");
    const added = parts[0];
    const deleted = parts[1];
    // Everything after the second tab is the path. Renames keep both sides in
    // one field ("old => new"), which still ends with the new path, so the
    // skip patterns match either way.
    const path = parts.slice(2).join("\t");
    const isBinary = added === "-" || deleted === "-";
    const rowLines = isBinary
      ? 0
      : (Number.parseInt(added, 10) || 0) + (Number.parseInt(deleted, 10) || 0);
    if (path && skipped(path)) {
      excludedLines += rowLines;
      excludedFiles += 1;
      continue;
    }
    lines += rowLines;
    files += 1;
  }

  const changedFiles = nameOnly
    .split("\n")
    .filter((line) => line.length > 0 && !skipped(line)).length;
  if (changedFiles > files) files = changedFiles;

  const overLines = lines > MAX_CHANGED_LINES;
  const overFiles = files > MAX_CHANGED_FILES;
  if (overLines || overFiles) {
    const reasons: string[] = [];
    if (overLines) reasons.push(`${lines} changed lines (hard gate ${MAX_CHANGED_LINES})`);
    if (overFiles) reasons.push(`${files} changed files (hard gate ${MAX_CHANGED_FILES})`);
    // A documented exception downgrades the block to a warning so the reason
    // stays visible in the transcript instead of silently passing.
    const exception = exceptionReason?.trim();
    if (exception) {
      reasons.push(`exception: ${exception}`);
      return { status: "warn", base, lines, files, excludedLines, excludedFiles, reasons };
    }
    return { status: "block", base, lines, files, excludedLines, excludedFiles, reasons };
  }

  const reasons: string[] = [];
  if (lines > SPLIT_CHANGED_LINES) {
    reasons.push(`${lines} changed lines — over the ${SPLIT_CHANGED_LINES}-line split threshold; actively consider splitting by responsibility`);
  } else if (lines > WARN_CHANGED_LINES) {
    reasons.push(`${lines} changed lines — over the ${WARN_CHANGED_LINES}-line target; review the change scope and assess decomposition`);
  }
  if (files > WARN_CHANGED_FILES) {
    reasons.push(`${files} changed files — over the ${WARN_CHANGED_FILES}-file review threshold`);
  }
  if (reasons.length > 0) {
    return { status: "warn", base, lines, files, excludedLines, excludedFiles, reasons };
  }
  return { status: "ok", base, lines, files, excludedLines, excludedFiles, reasons: [] };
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

export async function checkDivergence(
  runGit: GitRunner,
  envBase?: string,
  sourceRef = "HEAD",
): Promise<DivergenceVerdict> {
  const none: DivergenceVerdict = { status: "ok", base: null, behind: 0, conflicts: [] };
  const base = await resolveBase(runGit, envBase);
  if (!base) return none;

  const baseCommit = (await git(runGit, ["rev-parse", `${base}^{commit}`], true))?.trim();
  if (!baseCommit) return none;

  const behind = Number.parseInt(
    (await git(runGit, ["rev-list", "--count", `${sourceRef}..${base}`], true))?.trim() ?? "0",
    10,
  ) || 0;

  // merge-tree computes the merge without touching the worktree. Exit 1 means
  // conflicts; the output names them. Any other failure (old git, unusable
  // repo) means the gate cannot prove a conflict, so it must not block.
  const merge = await runGit(["merge-tree", "--write-tree", baseCommit, sourceRef]);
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
