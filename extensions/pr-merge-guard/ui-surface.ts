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

/** True when one changed path counts as a UI surface. */
export function isUiSurfacePath(path: string): boolean {
  const clean = path.replace(/^\.\//, "").replace(/^\/+/, "");
  if (clean === "") return false;
  const segments = clean.split("/");
  const file = segments[segments.length - 1] ?? "";
  const dot = file.lastIndexOf(".");
  const ext = dot >= 0 ? file.slice(dot).toLowerCase() : "";

  // A file under a UI directory is a surface, whatever its extension: the
  // directory itself is the signal.
  const inUiDir = segments.slice(0, -1).some((s) => UI_DIR_SEGMENTS.has(s.toLowerCase()));
  if (inUiDir) return true;

  if (UI_EXTENSIONS.has(ext)) return true;

  if (UI_TEMPLATES.has(ext)) {
    // A spec document describes a surface; it does not change one.
    const lower = clean.toLowerCase();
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
