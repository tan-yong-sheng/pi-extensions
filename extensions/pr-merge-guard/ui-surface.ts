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
// predictable, reviewable, and fails closed.
//
// It fails closed by construction: a path type we do not recognize is a
// surface, not a non-surface. An allowlist of "safe" types can only ever
// narrow what needs a human; a new template, renderer or asset format is
// then covered by default instead of waiting for someone to add it here.
//
// One exception needs content, not path: executable source (.ts/.js/.mjs/.cjs)
// can render a terminal UI without living under a UI directory, and treating
// every source file as a surface would gate ordinary changes. Those paths are
// therefore "content-classified" by the caller (pr-merge-guard/ui-content.ts,
// reached from ui-approval.ts), which reads the file at the PR head and looks
// for renderer markers. A
// source file with no marker is not a surface; one with a marker, or one that
// cannot be read, is.
// ---------------------------------------------------------------------------

/** Directory segments that hold rendered UI code. */
const UI_DIR_SEGMENTS = new Set([
  "ui",
  "components",
  "styles",
  "css",
  "views",
  "templates",
  "render",
  "renderer",
  "tui",
  "terminal",
]);

/** File extensions that carry a rendered surface. */
const UI_EXTENSIONS = new Set([
  ".tsx",
  ".jsx",
  ".mdx",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".less",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
]);

/** Extensions that render a surface but only inside a browser/app root. */
const UI_TEMPLATES = new Set([".html", ".htm"]);

/**
 * File types that never carry a rendered surface. This is the only
 * allowlist in the classifier, and it is a list of things that are SAFE, not
 * a list of things that are unsafe: anything outside it is treated as a
 * surface. Adding a type here is a decision that the type cannot be
 * rendered; leaving a type out only means it waits for a human.
 */
const SAFE_EXTENSIONS = new Set([
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".md",
  ".txt",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".sh",
  ".bash",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".sql",
  ".lock",
  ".snap",
  ".proto",
  ".graphql",
  ".gql",
  ".map",
  ".env",
  ".example",
]);

/**
 * Executable source types. Their path carries no rendered-surface signal, so
 * the merge guard reads the file content and looks for renderer markers
 * instead of trusting the extension. They stay in SAFE_EXTENSIONS for the
 * path-only stage; `isExecutableSourcePath` is the second stage.
 */
const EXECUTABLE_SOURCE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs"]);

/** True when a path is executable source whose surface is decided by content. */
export function isExecutableSourcePath(path: string): boolean {
	const file = path.split("/").pop() ?? "";
	const dot = file.lastIndexOf(".");
	if (dot < 0) return false;
	return EXECUTABLE_SOURCE_EXTENSIONS.has(file.slice(dot).toLowerCase());
}

/** Extensionless files that are known to carry no rendered surface. */
const SAFE_EXTENSIONLESS = new Set([
  "license",
  "licence",
  "notice",
  "authors",
  "contributors",
  "codeowners",
  "makefile",
  "dockerfile",
  "justfile",
  "procfile",
]);

/**
 * Dotfiles that are known to carry no rendered surface. A dotfile is a
 * config file by convention, but the convention is not a guarantee: a file
 * named `.html` or `.svg` would render, so only an explicit list of
 * config names is exempt. Anything else is a surface, which is the safe
 * side of the rule.
 */
const SAFE_DOTFILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".editorconfig",
  ".prettierrc",
  ".prettierignore",
  ".eslintrc",
  ".eslintignore",
  ".eslintrc.json",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.yml",
  ".eslintrc.yaml",
  ".npmrc",
  ".nvmrc",
  ".node-version",
  ".nvmrc",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".profile",
  ".env",
  ".env.example",
  ".dockerignore",
  ".npmignore",
  ".gitleaks.toml",
]);

/**
 * Directory names that hold documentation rather than a shipped surface.
 */
const DOC_DIR_NAMES = new Set(["docs", "doc", "specs"]);

/**
 * Roots whose documentation directories are documentation.
 *
 * The exception for HTML is explicit, because a documentation directory is
 * not a guarantee: `src/docs/settings.html` is a shipped page that would
 * otherwise merge without the approval the policy requires. Only a known
 * root carries the exception, so a new source root (`src/`, `web/`, ...)
 * keeps its HTML as a surface until somebody names it here.
 */
const DOC_ROOTS = new Set(["docs", "doc", "specs", "extensions"]);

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

/**
 * True when a normalized path is documentation rather than a shipped page.
 *
 * The exception applies to a documentation directory under a known root
 * (`docs/spec.html`, `extensions/docs/spec.html`), and to a documentation
 * directory directly at the repository root. A documentation directory
 * inside another root (`src/docs/settings.html`) is a shipped page: the
 * directory name alone does not make it documentation.
 */
function isDocPath(segments: readonly string[]): boolean {
	if (segments.length < 2) return false;
	const dirs = segments.slice(0, -1).map((s) => s.toLowerCase());
	for (let i = 0; i < dirs.length; i += 1) {
		if (!DOC_DIR_NAMES.has(dirs[i] ?? "")) continue;
		// A documentation directory at the repository root, or directly under
		// a known root (`extensions/docs/adr/...`), holds documents. A
		// documentation directory deeper in the tree (`src/docs/settings.html`)
		// does not: the directory name alone is not evidence.
		if (i === 0) return true;
		if (i === 1 && DOC_ROOTS.has(dirs[0] ?? "")) return true;
		// The task-orchestrator extension keeps its tracked specs (including
		// one HTML visual spec) under its own docs directory. That is
		// documentation, not a shipped page; other extensions' docs
		// directories (e.g. extensions/lib/docs) are not exempt.
		if (i === 2 && dirs[0] === "extensions" && dirs[1] === "task-orchestrator") return true;
	}
	return false;
}

/** True when one changed path counts as a UI surface. */
export function isUiSurfacePath(path: string): boolean {
	const clean = path.replace(/^\.\//, "").replace(/^\/+/, "");
	// An empty or unreadable path cannot be shown to be non-rendered.
	if (clean === "") return true;
	const normalized = normalizeSegments(clean.split("/"));
	// A path that escapes the root cannot be classified: treat it as a
	// surface so the approval policy applies rather than being skipped.
	if (normalized === null) return true;
	const segments = normalized;
	const file = segments[segments.length - 1] ?? "";
	const dot = file.lastIndexOf(".");
	// A leading dot is not an extension: `.gitignore` and `.prettierrc` are
	// dotfile names, not files with an unknown extension.
	const ext = dot > 0 ? file.slice(dot).toLowerCase() : "";

	// A file under a UI directory is a surface, whatever its extension: the
	// directory itself is the signal.
	const inUiDir = segments.slice(0, -1).some((s) => UI_DIR_SEGMENTS.has(s.toLowerCase()));
	if (inUiDir) return true;

	if (UI_EXTENSIONS.has(ext)) return true;

	if (UI_TEMPLATES.has(ext)) {
		// A spec document describes a surface; it does not change one. The
		// check runs on the normalized path, so `docs/../src/app.html` is
		// read as `src/app.html` and stays a shipped page.
		return !isDocPath(segments);
	}

	if (ext !== "") return !SAFE_EXTENSIONS.has(ext);

	// No extension: a dotfile (`.gitignore`, `.prettierrc`) is a config file,
	// and only a known-safe name is not a surface. A dotfile with a name
	// outside the list (`.html`, `.svg`) would render, so it stays a
	// surface.
	if (file.startsWith(".")) return !SAFE_DOTFILES.has(file.toLowerCase());
	return !SAFE_EXTENSIONLESS.has(file.toLowerCase());
}

/** The UI-surface paths among a list of changed files. */
export function uiSurfacePaths(paths: readonly string[]): string[] {
	return paths.filter((p) => isUiSurfacePath(p));
}

/** True when any changed path is a UI surface. */
export function hasUiSurface(paths: readonly string[]): boolean {
	return paths.some((p) => isUiSurfacePath(p));
}
