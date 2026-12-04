/**
 * Read a whole git tree's blob sizes in one call.
 *
 * Why this exists: `git cat-file -s` takes exactly one object, so measuring N
 * staged files one at a time costs N spawns (~3.5 ms each). The commit gate
 * measured 50 staged files at ~200 ms of pure waiting before the agent's
 * commit could start. `git ls-tree -r -l` reports every entry of a tree with
 * its size, so the same answer costs one spawn.
 *
 * The two entry points are deliberately failure-shaped: both return null when
 * git cannot answer, so a caller can fall back to per-file lookups instead of
 * deciding anything on its own.
 */

/** The subset of a git runner these helpers need. `GitRunner` satisfies it. */
export type TreeGitRunner = (args: string[]) => Promise<{
  code: number;
  stdout: string;
  stderr: string;
}>;

/** The tree the index currently records. Null when git cannot write it. */
export async function indexTree(runGit: TreeGitRunner): Promise<string | null> {
  const result = await runGit(["write-tree"]);
  if (result.code !== 0) return null;
  const tree = result.stdout.trim();
  return tree.length > 0 ? tree : null;
}

/**
 * The blob sizes of a whole tree, keyed by path. Null when the tree cannot
 * be read.
 *
 * `-z` is required, not optional: without it git QUOTES a path that holds a
 * non-ASCII byte (`"caf\303\251.txt"`), and the staged-file list this is
 * matched against comes from `git diff --cached -z` and is raw. A quoted name
 * would simply not match, and an oversized file would slip past the gate.
 * With `-z` the paths are raw and NUL-separated.
 *
 * A gitlink (a submodule) has no size, and git writes `-` for it. That maps
 * to "not a blob in the index", which is what a per-file `cat-file -s`
 * reported for a submodule, so the skip behaviour is unchanged.
 */
export async function treeBlobSizes(
  runGit: TreeGitRunner,
  treeish: string
): Promise<Map<string, number> | null> {
  const result = await runGit(["ls-tree", "-r", "-l", "-z", "--full-tree", treeish]);
  if (result.code !== 0) return null;
  const sizes = new Map<string, number>();
  for (const entry of result.stdout.split("\0")) {
    if (!entry) continue;
    // `<mode> <type> <object> <size>\t<path>`
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab);
    const path = entry.slice(tab + 1);
    const parts = meta.split(/\s+/);
    if (parts.length < 4) continue;
    const size = Number.parseInt(parts[3]!, 10);
    if (!Number.isFinite(size)) continue; // A gitlink: `-`.
    sizes.set(path, size);
  }
  return sizes;
}
