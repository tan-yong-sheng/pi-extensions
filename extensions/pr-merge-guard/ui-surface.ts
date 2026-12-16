// ---------------------------------------------------------------------------
// UI-surface classification
//
// A UI-surface pull request is one whose diff changes something a person
// looks at: a component, a style, a template, or a rendered surface. The
// merge policy for those differs from the rest of the guard: they wait for a
// human, at every risk tier, because only a person can judge the change.
//
// The classification is static and path-based on purpose. A heuristic on the
// diff content would let a UI change hide behind a refactor; a path rule is
// predictable, reviewable, and fails closed for the paths we name.
// ---------------------------------------------------------------------------

/** Directory segments that hold rendered UI code. */
const UI_DIR_SEGMENTS = new Set(["ui", "components", "styles", "css", "views", "templates"]);

/** File extensions that carry a rendered surface. */
const UI_EXTENSIONS = new Set([".tsx", ".jsx", ".vue", ".svelte", ".css", ".scss", ".less"]);

/** Extensions that render a surface but only inside a browser/app root. */
const UI_TEMPLATES = new Set([".html"]);

/** Path prefixes whose HTML is a document spec, not a shipped surface. */
const DOC_PREFIXES = ["docs/", "doc/", "specs/"];

/**
 * Resolve `.` and `..` in a path, so a traversal segment cannot smuggle a
 * shipped surface past the documentation-prefix exception (`docs/../src/app.html`
 * is a shipped page, not a spec). Returns null when the path escapes the
 * root, which the caller treats as a surface: an unreadable path is not
 * evidence that nothing is rendered.
 */
function normalizeSegments(segments: readonly string[]): string[] | null {
	const out: string[] = [];
	for (const segment of segments) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (out.length === 0) return null;
			out.pop();
			continue;
		}
		out.push(segment);
	}
	return out;
}

/** True when one changed path counts as a UI surface. */
export function isUiSurfacePath(path: string): boolean {
	const clean = path.replace(/^\.\//, "").replace(/^\/+/, "");
	if (clean === "") return false;
	const normalized = normalizeSegments(clean.split("/"));
	// A path that escapes the root cannot be classified: treat it as a
	// surface so the approval policy applies rather than being skipped.
	if (normalized === null) return true;
	const segments = normalized;
  const file = segments[segments.length - 1] ?? "";
  const dot = file.lastIndexOf(".");
  const ext = dot >= 0 ? file.slice(dot).toLowerCase() : "";

  // A file under a UI directory is a surface, whatever its extension: the
  // directory itself is the signal.
  const inUiDir = segments.slice(0, -1).some((s) => UI_DIR_SEGMENTS.has(s.toLowerCase()));
  if (inUiDir) return true;

  if (UI_EXTENSIONS.has(ext)) return true;

  if (UI_TEMPLATES.has(ext)) {
    // A spec document describes a surface; it does not change one. The
    // check runs on the normalized path, so `docs/../src/app.html` is
    // read as `src/app.html` and stays a shipped page.
    const lower = segments.join("/").toLowerCase();
    return !DOC_PREFIXES.some((p) => lower.includes(`/${p}`) || lower.startsWith(p));
  }
  return false;
}

/** The UI-surface paths among a list of changed files. */
export function uiSurfacePaths(paths: readonly string[]): string[] {
  return paths.filter((p) => isUiSurfacePath(p));
}

/** True when any changed path is a UI surface. */
export function hasUiSurface(paths: readonly string[]): boolean {
  return paths.some((p) => isUiSurfacePath(p));
}
