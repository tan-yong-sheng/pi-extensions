/**
 * Read git tree blob sizes without one spawn per file.
 *
 * Why this exists: `git cat-file -s` takes exactly one object, so measuring N
 * staged files one at a time costs N spawns (~3.5 ms each). The commit gate
 * measured 50 staged files at ~200 ms of pure waiting before the agent's
 * commit could start. `git ls-tree -r -l` reports every entry of a tree with
 * its size, so the same answer costs one spawn per batch of paths.
 *
 * Both entry points are deliberately failure-shaped: they return null when git
 * cannot answer, so a caller falls back to per-file lookups instead of
 * deciding anything on its own. That includes a partial answer, which is the
 * dangerous shape here - a listing cut short looks exactly like "these files
 * are not in the tree".
 */

/** The subset of a git runner these helpers need. `GitRunner` satisfies it. */
export type TreeGitRunner = (args: string[]) => Promise<{
  code: number;
  stdout: string;
  stderr: string;
  stdoutTruncated?: boolean;
}>;

/**
 * How many paths one `ls-tree` call may carry.
 *
 * A pathspec keeps the output proportional to the staged files instead of the
 * whole repository, but the paths ride in argv and `execve` has a hard limit,
 * so a commit that stages thousands of files is read in batches rather than
 * all at once.
 */
const MAX_PATHSPEC = 200;

/** The tree the index currently records. Null when git cannot write it. */
export async function indexTree(runGit: TreeGitRunner): Promise<string | null> {
  const result = await runGit(["write-tree"]);
  if (result.code !== 0) return null;
  const tree = result.stdout.trim();
  return tree.length > 0 ? tree : null;
}

/**
 * One `ls-tree` call, or null when git cannot answer.
 *
 * A truncated listing is treated as no answer rather than a partial one. The
 * runner stops reading stdout at a fixed cap, and the paths past that cap are
 * simply absent - which the caller would read as "not a blob in the index" and
 * skip. A partial map can therefore hide an oversized file, so it is dropped.
 */
async function readTreeSizes(
  runGit: TreeGitRunner,
  treeish: string,
  paths: readonly string[] | null
): Promise<Map<string, number> | null> {
  const args = ["ls-tree", "-r", "-l", "-z", "--full-tree", treeish];
  if (paths) args.push("--", ...paths.map((path) => `:(literal)${path}`));
  const result = await runGit(args);
  if (result.code !== 0 || result.stdoutTruncated === true) return null;

  const sizes = new Map<string, number>();
  for (const entry of result.stdout.split("\0")) {
    if (entry.length === 0) continue;
    // `<mode> SP <type> SP <object> SP* <size> TAB <path>`
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(/ +/);
    if (meta[1] !== "blob") continue;
    const path = entry.slice(tab + 1);
    const size = Number.parseInt(meta[3]!, 10);
    if (!Number.isFinite(size)) continue; // A gitlink: `-`.
    sizes.set(path, size);
  }
  return sizes;
}

/**
 * The blob sizes of a tree, keyed by path. Null when the tree cannot be read.
 *
 * `-z` is required, not optional: without it git QUOTES a path that holds a
 * non-ASCII byte (`"caf\303\251.txt"`), and the staged-file list this is
 * matched against comes from `git diff --cached -z` and is raw. A quoted name
 * would simply not match, and an oversized file would slip past the gate.
 * With `-z` the paths are raw and NUL-separated.
 *
 * `:(literal)` is required for the same reason on the way in: a pathspec is a
 * pattern by default, so a file called `a[1].txt` would be read as a character
 * class and quietly match nothing.
 *
 * A gitlink (a submodule) has no size, and git writes `-` for it. That maps
 * to "not a blob in the index", which is what a per-file `cat-file -s`
 * reported for a submodule, so the skip behaviour is unchanged.
 *
 * Pass `paths` to read only those entries: the cost then follows the files
 * being checked rather than the size of the repository, and the listing stays
 * far below the runner's output cap on any commit. Omit it to read the whole
 * tree, which is only worth it when the caller wants many entries anyway.
 */
export async function treeBlobSizes(
  runGit: TreeGitRunner,
  treeish: string,
  paths?: readonly string[]
): Promise<Map<string, number> | null> {
  if (paths && paths.length === 0) return new Map();

  const batches: (readonly string[] | null)[] = paths
    ? Array.from({ length: Math.ceil(paths.length / MAX_PATHSPEC) }, (_, i) =>
        paths.slice(i * MAX_PATHSPEC, (i + 1) * MAX_PATHSPEC)
      )
    : [null];

  const sizes = new Map<string, number>();
  for (const batch of batches) {
    const read = await readTreeSizes(runGit, treeish, batch);
    // A missing batch means the map would be partial, and a partial map reads
    // as "these files are not in the tree", which skips the size check.
    if (read === null) return null;
    for (const [path, size] of read) sizes.set(path, size);
  }
  return sizes;
}
