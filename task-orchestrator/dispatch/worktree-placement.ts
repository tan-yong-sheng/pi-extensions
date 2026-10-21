// worktree-placement.ts
//
// The one place that decides *where* a new worktree goes (issue #34). Fixed
// precedence, evaluated top-down; the first satisfiable step wins. Discovery
// (`git worktree list`) never feeds this decision — it feeds inventory and
// lifecycle, which live elsewhere.

export type PlacementStep = "explicit" | "existing" | "in-repo-default" | "global-fallback";

export type Placement = {
	/** Directory new worktrees go in. Not created here. */
	dir: string;
	step: PlacementStep;
	/** Why this step won, for the digest and for tests. */
	reason: string;
};

/** A refusal is a value, not an exception. Callers differ in what they must do
 * about it — the plan path reports an error, the claim path refuses with
 * `claimed:false` — and a throw forced one of them to swallow it, which is how
 * a volatile tree slipped back into the production path. */
export type PlacementResult = { ok: true; placement: Placement } | { ok: false; reason: string };

export type PlacementProbe = {
	join: (...parts: string[]) => string;
	basename: (p: string) => string;
	dirname: (p: string) => string;
	isDir: (p: string) => boolean;
	isWritable: (p: string) => boolean;
	readFile: (p: string) => string | null;
	writeFile: (p: string, body: string) => void;
	/** Create a directory and its parents. Needed before claiming the fallback
	 * marker: the dir does not exist on first use. */
	mkdirp: (p: string) => void;
	/** Entry names directly under a dir, or [] when unreadable. Lets step 2 find a
	 * worktrees dir under a name this file has never heard of. */
	listDir: (p: string) => string[];
	home: string | null;
};

/** In-repo worktrees dirs, in the order we prefer them when more than one
 * exists. `.worktrees` is the standard; `.pi/worktrees` is this repo's legacy
 * layout and stays second so an existing legacy tree is reused rather than
 * abandoned; the rest are conventions other agents leave behind. An existing
 * dir *is* the convention — reusing it beats forcing a new one. */
export const EXISTING_WORKTREE_DIRS = [".worktrees", ".pi/worktrees", ".claude/worktrees"] as const;

/** New trees default here when nothing already exists. */
export const IN_REPO_DEFAULT = ".worktrees";

/** Durable trees never live on volatile storage: the whole point is that
 * uncommitted agent work survives shutdown and reboot. */
const VOLATILE_ROOTS = ["/tmp", "/var/tmp", "/dev/shm"];

/** A dir name that reads as a worktrees container. Deliberately narrow: the name
 * must end in "worktrees" (so `.worktrees`, `.pi/worktrees`, `worktrees`, and
 * `my-worktrees` qualify) and must not be a plain file-like name. This is how
 * step 2 honours "whatever its name" without adopting every unrelated dir. */
export function isWorktreesLikeDir(name: string): boolean {
	// The segment must BE "worktrees" or end in a separator + "worktrees".
	// A bare `endsWith` also matches `notworktrees`, which would adopt a repo that
	// merely has the word in its name.
	return /^worktrees$/i.test(name) || /[.\-_/]worktrees$/i.test(name);
}

export function isVolatilePath(dir: string): boolean {
	return VOLATILE_ROOTS.some((root) => dir === root || dir.startsWith(`${root}/`));
}

/** Sanitize a path segment so it can name a directory: no separators, no
 * traversal, nothing a shell would reinterpret. */
function sanitizeSegment(value: string, fallback: string): string {
	const cleaned = value
		.replace(/[^A-Za-z0-9._-]/g, "-")
		.replace(/^[.-]+/, "")
		.replace(/[.-]+$/, "");
	return cleaned.length > 0 ? cleaned : fallback;
}

export type PlacementInput = {
	/** Canonical repo root (see findCanonicalGitRoot). */
	root: string;
	/** Step 1 value, already resolved by the caller: `git config worktree.dir`
	 * or a project AGENTS.md entry. The caller reads config because that needs
	 * a git runner; keeping it an input keeps this function pure. */
	explicitDir?: string | null;
	probe: PlacementProbe;
};

/** Resolve where a new worktree belongs.
 *
 * Ladder:
 *   1. explicit override (config / AGENTS.md), used verbatim
 *   2. any worktrees dir already present in the repo, whichever name it uses
 *   3. `.worktrees/` in the repo, the in-repo default
 *   4. `~/.pi/agent/worktrees/<repo>/`, only when step 3 is not writable
 *
 * A step whose target is volatile storage is skipped rather than honoured:
 * /tmp trees lose uncommitted work on reboot, which is the failure this
 * standard exists to prevent. */
export function resolveWorktreePlacement(input: PlacementInput): PlacementResult {
	const { root, probe } = input;

	// A repo that itself sits on volatile storage is not a durable home for a tree,
	// whichever step would have won. Checked before every step, so no step can
	// smuggle a /tmp tree through — including step 1.
	if (isVolatilePath(root)) {
		return {
			ok: false,
			reason: `repo root ${root} is in volatile storage; a durable worktree needs a repo on persistent storage`,
		};
	}

	// Step 1: an explicit preference beats every inferred rule.
	const explicit = input.explicitDir?.trim();
	if (explicit) {
		const dir = explicit.startsWith("/") ? explicit : probe.join(root, explicit);
		if (isVolatilePath(dir)) {
			return {
				ok: false,
				reason: `worktree.dir points at volatile storage (${dir}); durable worktrees must not live in ${VOLATILE_ROOTS.join(", ")}`,
			};
		}
		return {
			ok: true,
			placement: { dir, step: "explicit", reason: "explicit override (worktree.dir or project AGENTS.md)" },
		};
	}

	// Step 2: an existing in-repo worktrees dir is the established convention.
	for (const name of EXISTING_WORKTREE_DIRS) {
		const dir = probe.join(root, name);
		if (probe.isDir(dir)) {
			return { ok: true, placement: { dir, step: "existing", reason: `existing worktrees dir ${name}` } };
		}
	}
	// The spec says "any name", which a fixed list cannot honour. One `readdir` of
	// the root is bounded, and adopting a name we have not seen beats stranding the
	// trees already under it. Sorted, so the winner is deterministic.
	for (const name of probe.listDir(root).sort()) {
		if (EXISTING_WORKTREE_DIRS.some((known) => known === name)) continue;
		const dir = probe.join(root, name);
		if (probe.isDir(dir) && isWorktreesLikeDir(name)) {
			return { ok: true, placement: { dir, step: "existing", reason: `existing worktrees dir ${name}` } };
		}
	}

	// Step 3: the in-repo default, unless the root is not writable.
	const inRepo = probe.join(root, IN_REPO_DEFAULT);
	if (probe.isWritable(root)) {
		return {
			ok: true,
			placement: { dir: inRepo, step: "in-repo-default", reason: `in-repo default ${IN_REPO_DEFAULT}` },
		};
	}

	// Step 4: documented escape hatch, and only on a real writability failure.
	if (probe.home === null) {
		return {
			ok: false,
			reason: `repo root ${root} is not writable and no home directory is known, so the global fallback has nowhere to point`,
		};
	}
	const base = probe.join(probe.home, ".pi", "agent", "worktrees", sanitizeSegment(probe.basename(root), "repo"));
	// A home under /tmp is common in containers and CI images. The fallback must not
	// smuggle a volatile tree in through its own path — the invariant is that the
	// ladder never RETURNS a volatile dir, not merely that it never selects one.
	if (isVolatilePath(base)) {
		return {
			ok: false,
			reason: `the global fallback ${base} is on volatile storage; no durable location is available`,
		};
	}
	return {
		ok: true,
		placement: { dir: disambiguate(base, root, probe), step: "global-fallback", reason: "repo root not writable" },
	};
}

/** Two repos can share a basename. The first claimant keeps the plain name and
 * records its root; any other root gets a suffix. The suffix must distinguish
 * *roots*, not just parents: `/one/team/repo` and `/two/team/repo` share the
 * basename AND the parent basename, so `--team` alone would alias them. A short
 * digest of the full root is collision-resistant and stable across runs. */
function disambiguate(base: string, root: string, probe: PlacementProbe): string {
	const suffixed = (): string => {
		const parent = sanitizeSegment(probe.basename(probe.dirname(root)), "root");
		return `${base}--${parent}-${rootDigest(root)}`;
	};
	const marker = `${base}/.root`;
	const owner = probe.readFile(marker);
	if (owner !== null && owner !== root) return suffixed();
	if (owner === null) {
		try {
			probe.mkdirp(base);
			probe.writeFile(marker, root);
		} catch {
			// A failed claim must not silently alias two repos.
			return suffixed();
		}
	}
	return base;
}

/** Stable short digest of a root path, so the suffix disambiguates two repos that
 * share both their basename and their parent's basename. Not cryptographic — it
 * only has to separate sibling layouts cheaply and deterministically. */
function rootDigest(root: string): string {
	let hash = 0;
	for (let i = 0; i < root.length; i += 1) {
		hash = (hash * 31 + root.charCodeAt(i)) | 0;
	}
	return (hash >>> 0).toString(36).slice(0, 6);
}
