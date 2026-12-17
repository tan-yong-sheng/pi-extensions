// ---------------------------------------------------------------------------
// Content classification for executable source
//
// A .ts/.js/.mjs/.cjs file outside a UI directory can still draw the terminal
// UI, and treating every source file as a surface would gate ordinary
// changes. The path rules in ui-surface.ts therefore leave executable source
// to this second stage: read the file at the PR head (or the base, for the
// old side of a rename or a deletion) and look for renderer markers.
//
// It fails closed: a file that cannot be read, or that is missing at both
// commits, counts as a surface, because an unreadable file cannot be shown to
// be non-rendered.
// ---------------------------------------------------------------------------

import type { GhRunner } from "../lib/pr-snapshot.ts";

/** Changed-file blobs read per GraphQL call when scanning for renderer markers. */
const BLOB_BATCH = 20;

/**
 * The most executable-source files read in one check. A PR that changes more
 * than this is treated as a surface without reading it: the read is bounded,
 * so a huge PR cannot stall the merge check or exhaust the API rate limit,
 * and the verdict stays on the safe side.
 */
const MAX_BLOB_READS = 200;

/**
 * Renderer methods that install a rendered surface: a widget, a status or
 * header line, an editor component or text, a footer, a custom component, an
 * autocomplete provider, a working indicator, a theme or the window title.
 */
const RENDERER_METHODS = [
	"setWidget",
	"setStatus",
	"setEditorComponent",
	"setEditorText",
	"setFooter",
	"setHeader",
	"setTitle",
	"addAutocompleteProvider",
	"pasteToEditor",
	"setWorkingMessage",
	"setWorkingVisible",
	"setWorkingIndicator",
	"setHiddenThinkingLabel",
	"setToolsExpanded",
	"setTheme",
	"custom",
].join("|");

/**
 * Renderer markers in executable source. A source file can draw the terminal
 * UI by importing the TUI library or by calling one of the renderer methods.
 *
 * The method name is what matters, not the receiver: the receiver may be
 * `ctx.ui`, an aliased `statusUi`, or `ctx["ui"]`, so the marker matches the
 * call shape rather than one spelling of the receiver. A file that pulls a
 * renderer method out of the UI context (`const { setWidget } = ctx.ui`)
 * counts too, because the call itself is then unqualified.
 *
 * A method that is only declared (`setWidget(key: string) {}` in a mock or
 * an interface) does not count: declaring a name renders nothing.
 *
 * `notify` is deliberately not a marker: it is a transient message, not a
 * rendered surface, and gating it would catch ordinary event reporting.
 */
const RENDERER_MARKER = new RegExp(
	[
		"@earendil-works/pi-tui",
		// A qualified member reference, whatever the receiver:
		// `ctx.ui.setWidget(`, `statusUi.setWidget(`, `ctx.ui?.setWidget?.(`,
		// `ctx.ui!.setWidget(`, or a reference saved to a variable
		// (`const draw = ctx.ui.setWidget`). Matching the member reference
		// rather than only the call also catches an alias.
		`[!?]*\\.\\s*(?:${RENDERER_METHODS})\\b`,
		// A bracket member reference: `ctx.ui["setWidget"]`,
		// `ctx.ui['setWidget']`, or a backtick-quoted key. The quoted method
		// name is the marker, whether it is called or saved as a value.
		`\\[\\s*["'\\x60](?:${RENDERER_METHODS})["'\\x60]\\s*\\]`,
		// An unqualified call, including an optional call (`setWidget?.(`).
		// A declaration is excluded by the shape that follows the argument
		// list: a body (`{`) or a return type (`:`) means it is a signature,
		// not a call.
		`(?<![.\\w$])(?:${RENDERER_METHODS})\\s*(?:<[^>]*>\\s*)?(?:\\?\\.\\s*)?\\((?![^()]*\\)\\s*[:{])`,
		// An unqualified reference used as a value or alias: destructuring
		// (`{ setWidget }`), assignment (`= setWidget`), argument
		// (`(setWidget`), or a return.
		`(?<![.\\w$])(?:\\{|\\}|=|,|\\(|\\[|\\breturn\\b|\\bawait\\b)\\s*(?:${RENDERER_METHODS})\\b`,
	].join("|"),
);

/** One file to read: the path and the commit to read it at. */
interface BlobRead {
  path: string;
  ref: string;
}

/**
 * Read file contents at one commit, batched into single GraphQL calls.
 * Returns one text per requested read, aligned with the input: null when the
 * path is not a readable blob there (deleted, renamed away, a tree, or a
 * submodule). Any read failure is an error, never a silent null.
 */
async function fetchBlobTexts(
  owner: string,
  repo: string,
  reads: readonly BlobRead[],
  runGh: GhRunner,
): Promise<{ texts: (string | null)[] } | { error: string }> {
  const texts: (string | null)[] = new Array(reads.length).fill(null);
  for (let start = 0; start < reads.length; start += BLOB_BATCH) {
    const batch = reads.slice(start, start + BLOB_BATCH);
    const fields = batch
      .map((read, index) => {
        const alias = `f${start + index}`;
        return `${alias}:object(expression:${JSON.stringify(`${read.ref}:${read.path}`)}){... on Blob{text}}`;
      })
      .join(" ");
    const query =
      `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}){${fields}}}`;
    const res = await runGh(["api", "graphql", "-f", `query=${query}`], undefined);
    if (!res.ok) {
      return { error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
    }
    let data: {
      data?: { repository?: Record<string, { text?: unknown } | null> | null } | null;
      errors?: unknown;
    };
    try {
      data = JSON.parse(res.stdout) as typeof data;
    } catch {
      return { error: "gh api graphql returned non-JSON output for file contents" };
    }
    if (typeof data !== "object" || data === null) {
      return { error: "gh api graphql returned an unexpected response for file contents" };
    }
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const messages = data.errors.map((e) => (e as { message?: unknown } | null)?.message ?? "unknown");
      return { error: messages.join("; ").slice(0, 300) };
    }
    const repoNode = data.data?.repository;
    if (typeof repoNode !== "object" || repoNode === null) {
      return { error: "gh api graphql returned no repository for file contents" };
    }
    batch.forEach((_, index) => {
      const node = repoNode[`f${start + index}`];
      const text = node?.text;
      texts[start + index] = typeof text === "string" ? text : null;
    });
  }
  return { texts };
}

/**
 * Classify executable-source paths by content: a file that imports the TUI
 * library or installs a rendered component is a surface. The current side of
 * a rename is read at the head; the previous side at the base. A modified
 * file is read at both commits, because a change that removes the last
 * renderer marker still changes what is rendered. A file deleted at the head
 * is retried at the base, and a file that cannot be read at all counts as a
 * surface, because an unreadable file cannot be shown to be non-rendered.
 */
export async function contentSurfacePaths(
  owner: string,
  repo: string,
  headOid: string | null,
  baseOid: string | null,
  current: readonly string[],
  previous: readonly string[],
  deleted: readonly string[],
  modified: readonly string[],
  runGh: GhRunner,
): Promise<{ paths: string[] } | { error: string }> {
  const reads: BlobRead[] = [];
  if (current.length > 0) {
    if (!headOid) {
      return { error: "could not read the PR head commit, so executable-source files cannot be classified" };
    }
    for (const path of current) reads.push({ path, ref: headOid });
  }
  // The base side of the change: the old path of a rename, and the old
  // content of a modified file. A modification that drops the last renderer
  // marker still changes what the user sees, so the old content decides
  // whether the file was a surface at all.
  const basePaths = new Set<string>(previous);
  for (const path of modified) basePaths.add(path);
  if (basePaths.size > 0) {
    if (!baseOid) {
      return { error: "could not read the PR base commit, so the previous side of a change cannot be classified" };
    }
    for (const path of basePaths) reads.push({ path, ref: baseOid });
  }
  if (reads.length > MAX_BLOB_READS) {
    // Too many executable-source files to read within a bounded check. The
    // PR is treated as a surface without reading it: the read stays bounded
    // and the verdict stays on the safe side.
    return { paths: [...new Set([...current, ...previous])] };
  }
  const first = await fetchBlobTexts(owner, repo, reads, runGh);
  if ("error" in first) return first;

  const surfaces = new Set<string>();
  // Files the PR deletes: legitimately absent at the head, so their old
  // content is read at the base instead. Any other file missing at the head
  // is an unreadable blob, and must not be classified from its old contents.
  const deletedSet = new Set(deleted);
  const missing: { path: string }[] = [];
  reads.forEach((read, index) => {
    const text = first.texts[index];
    if (text === null) {
      // Only the current side can be missing at the head, and only when the
      // PR deletes it; the previous side was read at the base, where it must
      // exist.
      if (read.ref === headOid && deletedSet.has(read.path)) missing.push({ path: read.path });
      else surfaces.add(read.path);
      return;
    }
    if (RENDERER_MARKER.test(text)) surfaces.add(read.path);
  });

  if (missing.length > 0) {
    // The retries are reads too, so they count against the same bound. A
    // PR whose deletions would push the check past it is treated as a
    // surface without the retry: the read stays within the advertised
    // bound and the verdict stays on the safe side.
    if (reads.length + missing.length > MAX_BLOB_READS) {
      for (const entry of missing) surfaces.add(entry.path);
    } else if (!baseOid) {
      // A deletion whose old content cannot be read cannot be shown to be
      // non-rendered.
      for (const entry of missing) surfaces.add(entry.path);
    } else {
      const retry = await fetchBlobTexts(
        owner,
        repo,
        missing.map((entry) => ({ path: entry.path, ref: baseOid })),
        runGh,
      );
      if ("error" in retry) return retry;
      missing.forEach((entry, i) => {
        const text = retry.texts[i];
        if (text === null || RENDERER_MARKER.test(text)) surfaces.add(entry.path);
      });
    }
  }
  return { paths: [...surfaces] };
}
