/**
 * Reading the current branch without spawning git.
 *
 * `git symbolic-ref --quiet --short HEAD` costs ~3.5 ms because it spawns a
 * process. The answer it gives is, in the ordinary case, one line of a file:
 * `.git/HEAD` holds `ref: refs/heads/<branch>`, and the short name is the
 * tail of that ref.
 *
 * So the fast path reads the file. It is used ONLY when the answer is
 * unambiguous, and it falls back to the spawn in every other case. The
 * fallback is not a nicety: this module is used by a guard, and a guard that
 * guesses wrong is worse than a guard that is slow.
 *
 * The cases that fall back, and why:
 *
 *   - `.git` is a FILE, not a directory: a linked worktree or a submodule.
 *     The git dir lives elsewhere and is named in the file.
 *   - `.git` is a directory but `HEAD` is missing: unreadable, so the answer
 *     is unknown.
 *   - `HEAD` does not start with `ref: `: detached HEAD, or an unborn branch
 *     in some layouts. Both are answered by git, not by a guess.
 *   - the ref is not `refs/heads/<name>`: HEAD points at a tag, a remote ref
 *     or a note. `symbolic-ref --short` would print the full ref; that is
 *     git's answer to make, not this module's.
 *   - the ref does not exist as a loose ref under `.git/refs/heads/`: git
 *     resolves refs through `packed-refs` too, and only git knows the full
 *     precedence. An absent loose ref proves nothing.
 *   - any repository-local environment variable is set: `GIT_DIR`,
 *     `GIT_WORK_TREE`, `GIT_COMMON_DIR` and friends outrank the working
 *     directory, and the file on disk may describe a different repository
 *     than the one the caller meant.
 *
 * In short: the fast path answers only the case where the file on disk and
 * git must agree, and refuses to guess everywhere else.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

/** A loose ref holds an object id: 64 hex characters plus a newline at most. */
const MAX_LOOSE_REF_BYTES = 200;

/**
 * Longest `packed-refs` the tag-ambiguity check will read.
 *
 * The check has to look where tags live, and a packed tag is the common case
 * after `git gc`. The cap keeps a pathological repository from turning a fast
 * path into a large read: past it, the answer is "cannot tell" and git is
 * asked instead.
 */
const MAX_PACKED_REFS_BYTES = 1 << 20;

/**
 * Repository-local environment variables that make a working directory's
 * `.git` describe something other than the repository the caller means.
 *
 * The list matches `LOCAL_REPO_ENV_VARS` in `git-env.ts`: those variables are
 * local to a repository and outrank both `cwd` and `-C`. When any of them is
 * set in this process, the on-disk `.git` cannot be trusted.
 */
const REPO_LOCAL_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_REPLACE_REF_BASE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
] as const;

/** True when a repository-local variable is set in this process. */
export function hasRepoLocalEnv(): boolean {
  return REPO_LOCAL_ENV_VARS.some((name) => {
    const value = process.env[name];
    return typeof value === "string" && value.length > 0;
  });
}

/** The `ref: ` prefix git writes in HEAD. */
const HEAD_REF_PREFIX = "ref: ";

/** The prefix of a branch ref. */
const HEADS_PREFIX = "refs/heads/";

/**
 * The current branch name read from `.git/HEAD`, or null when the file does
 * not answer the question unambiguously.
 *
 * Null means "ask git", never "there is no branch". Detached HEAD also
 * returns null: git answers it with a non-zero exit, and the caller treats
 * that as "no branch to protect", which the spawn path reproduces.
 */
export function readBranchFromHead(cwd: string): string | null {
  // A set repository-local variable outranks the working directory, so the
  // `.git` directory here may not be the repository the caller means.
  if (hasRepoLocalEnv()) return null;

  let gitDir: string;
  try {
    // `statSync` on the directory: a linked worktree has a `.git` FILE that
    // names a different git dir entirely.
    const stat = statSync(join(cwd, ".git"));
    if (!stat.isDirectory()) return null;
    gitDir = join(cwd, ".git");
    // A `.git` directory without the object store and the refs tree is not a
    // repository git accepts: git exits non-zero there, so answering a branch
    // from it would put the guard on a branch git says does not exist.
    if (!statSync(join(gitDir, "objects")).isDirectory()) return null;
    if (!statSync(join(gitDir, "refs")).isDirectory()) return null;
  } catch {
    // No `.git` here: not a repository, or not readable.
    return null;
  }

  let head: string;
  try {
    head = readFileSync(join(gitDir, "HEAD"), "utf8");
  } catch {
    return null;
  }

  const line = head.split("\n", 1)[0] ?? "";
  // The prefix is matched before any trimming: git rejects leading whitespace
  // in HEAD, and `symbolic-ref` then reports no branch at all. Trimming first
  // would answer a branch where git answers none, which is the one thing this
  // fast path must never do. Only trailing whitespace is dropped, because git
  // tolerates it.
  if (!line.startsWith(HEAD_REF_PREFIX)) return null;

  const ref = line.slice(HEAD_REF_PREFIX.length).replace(/\s+$/, "");
  if (!ref.startsWith(HEADS_PREFIX)) return null;

  const branch = ref.slice(HEADS_PREFIX.length);
  if (branch.length === 0) return null;
  // A ref with a `..` or a trailing dot is not a valid branch name, and git
  // would refuse it. A name that cannot be a branch is not this module's
  // to answer.
  if (!isValidBranchName(branch)) return null;

  // Only a LOOSE ref proves the branch exists. git also resolves refs from
  // `packed-refs`, and the precedence between a loose ref and a packed one
  // is git's business. An absent loose ref therefore proves nothing, so the
  // answer is deferred to git.
  const refPath = join(gitDir, "refs", "heads", ...branch.split("/"));
  const content = readLooseRefPrefix(refPath);
  if (content === null) return null;
  // A loose ref normally holds an object id, but git also accepts a symbolic
  // ref there: `refs/heads/a` containing `ref: refs/heads/b` makes git answer
  // `b` while HEAD names `a`. Answering `a` would put the guard on the wrong
  // branch, so a symbolic loose ref defers to git.
  if (content.startsWith("ref:")) return null;

  // git shortens a branch to its bare name only while that name is
  // unambiguous. With a tag of the same name, `symbolic-ref --short` prints
  // `heads/<branch>`, so answering the bare name here would disagree with the
  // command this replaces.
  if (tagSharesName(gitDir, branch) !== false) return null;

  return branch;
}

/**
 * True when a tag carries the branch's name, false when it does not, null
 * when that cannot be proven cheaply.
 *
 * `git symbolic-ref --short` prints `heads/<branch>` instead of `<branch>`
 * once a tag shares the name, because the short form would be ambiguous. A
 * tag lives either as a loose ref or in `packed-refs`, so both are checked;
 * a `packed-refs` too large to read answers null, which declines.
 */
function tagSharesName(gitDir: string, branch: string): boolean | null {
  try {
    lstatSync(join(gitDir, "refs", "tags", ...branch.split("/")));
    return true;
  } catch (error) {
    // A missing loose tag is expected. Any other lookup failure means the
    // ambiguity check is incomplete, so defer to git.
    if (!isErrno(error, "ENOENT")) return null;
  }

  const packedPath = join(gitDir, "packed-refs");
  let packed: string;
  try {
    const stat = statSync(packedPath);
    if (!stat.isFile() || stat.size > MAX_PACKED_REFS_BYTES) return null;
    const contents = readFileSync(packedPath);
    packed = contents.toString("utf8");
    if (!Buffer.from(packed, "utf8").equals(contents)) return null;
  } catch (error) {
    // Only a missing file proves there are no packed tags. Other read failures
    // leave the ambiguity check incomplete, so defer to git.
    return isErrno(error, "ENOENT") ? false : null;
  }
  return packedRefsContainsTag(packed, branch);
}

/** Validate packed-ref records before treating an absent tag as proven. */
function packedRefsContainsTag(contents: string, branch: string): boolean | null {
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();

  let sawRecord = false;
  let sorted = false;
  let hashLength: number | null = null;
  let previousName: string | null = null;
  let previousWasTag = false;
  let hasTag = false;
  const target = `refs/tags/${branch}`;

  for (const line of lines) {
    if (line.startsWith("#")) {
      if (sawRecord) return null;
      if (line.startsWith("# pack-refs with:") && line.split(/\s+/).includes("sorted")) sorted = true;
      continue;
    }
    if (line.startsWith("^")) {
      const oid = line.slice(1);
      if (!previousWasTag || !isPackedObjectId(oid, hashLength)) return null;
      previousWasTag = false;
      continue;
    }

    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/\S+)$/.exec(line);
    if (!match) return null;
    const oid = match[1]!;
    const ref = match[2]!;
    if (!isPackedObjectId(oid, hashLength) || !isValidPackedRefName(ref)) return null;
    if (sorted && previousName !== null && Buffer.compare(Buffer.from(ref), Buffer.from(previousName)) <= 0) {
      return null;
    }

    hashLength = oid.length;
    previousName = ref;
    previousWasTag = ref.startsWith("refs/tags/");
    sawRecord = true;
    if (ref === target) hasTag = true;
  }

  return hasTag;
}

function isPackedObjectId(oid: string, expectedLength: number | null): boolean {
  return (
    (oid.length === 40 || oid.length === 64) &&
    (expectedLength === null || oid.length === expectedLength) &&
    /^[0-9a-f]+$/.test(oid) &&
    !/^0+$/.test(oid)
  );
}

function isValidPackedRefName(ref: string): boolean {
  return ref.startsWith("refs/") && isValidBranchName(ref.slice("refs/".length));
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function readLooseRefPrefix(path: string): string | null {
  // On platforms without both flags, defer to git rather than opening a path
  // that might follow a symlink or block on a FIFO.
  if (!fsConstants.O_NOFOLLOW || !fsConstants.O_NONBLOCK) return null;

  let fd: number | undefined;
  try {
    // Bind the check to the opened file: O_NOFOLLOW rejects symlinks, while
    // O_NONBLOCK lets us inspect a FIFO without hanging before fstat rejects
    // it. fstat then bounds the regular file before reading.
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LOOSE_REF_BYTES) return null;

    // Only the `ref:` marker matters here. A single bounded read avoids
    // loading even a valid loose ref's full contents.
    const prefix = Buffer.alloc(4);
    const bytesRead = readSync(fd, prefix, 0, prefix.length, 0);
    return prefix.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The lookup is already declining; a close error cannot change it.
      }
    }
  }
}

/** The characters git refuses in a branch name. */
function isValidBranchName(branch: string): boolean {
  if (branch.startsWith("/") || branch.endsWith("/")) return false;
  if (branch.endsWith(".")) return false;
  if (branch.includes("..")) return false;
  if (branch.includes("//")) return false;
  if (branch.includes("@{")) return false;
  if (branch.startsWith("-")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f ~^:?*[\\]/.test(branch)) return false;
  // Per-component rules, checked here rather than as one regex over the whole
  // name: git rejects a component that begins with `.` or ends with `.lock`,
  // and accepts the same characters anywhere else. `refs/heads/.hidden` and
  // `refs/heads/main.lock` are names git refuses, so HEAD cannot legitimately
  // hold them - and `symbolic-ref` answers neither, so claiming one would put
  // the fast path on a branch git says does not exist.
  for (const component of branch.split("/")) {
    if (component.startsWith(".")) return false;
    if (component.endsWith(".lock")) return false;
  }
  return true;
}

