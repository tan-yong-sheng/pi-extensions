// worktree-placement.ts
//
// The one place that decides *where* a new worktree goes (issue #34). Fixed
// precedence, evaluated top-down; the first satisfiable step wins. Discovery
// (`git worktree list`) never feeds this decision — it feeds inventory and
// lifecycle, which live elsewhere.

import { tmpdir } from "node:os";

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
	/** Write a file only if it does not already exist; throw if it does. This is the
	 * atomic primitive the claim needs — `mkdirp` + `writeFile` cannot distinguish
	 * "I created it" from "someone else did", so two roots racing on the same base
	 * would both believe they owned it. */
	writeFileExclusive: (p: string, body: string) => void;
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
 * uncommitted agent work survives shutdown and reboot.
 *
 * The list is the OS temp dir plus the Unix volatile conventions that stay
 * volatile even when TMPDIR points elsewhere. `/private/*` covers the canonical
 * spelling macOS uses behind its `/tmp` and `/var` symlinks; path comparison
 * does not resolve symlinks, so both spellings have to be named. */
const VOLATILE_ROOTS = [
	"/tmp",
	"/private/tmp",
	"/var/tmp",
	"/private/var/tmp",
	"/dev/shm",
	"/var/folders",
	"/private/var/folders",
];

function normalizeVolatilePath(p: string): string {
	// Backslash is a separator only on Windows. On POSIX it is a legal
	// filename character, so converting it there would make a durable path
	// like /tmp\archive look like /tmp/archive and get it refused.
	const separated = process.platform === "win32" ? p.replace(/\\/g, "/") : p;
	const normalized = separated.replace(/\/+$/g, "");
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** True for a root that would make every path under it volatile: "/" on POSIX,
 * a drive root such as "c:" on Windows. */
function isDegenerateRoot(root: string): boolean {
	if (root === "") return true;
	if (root === "/") return true;
	// A Windows drive root normalizes to "c:" — every path on that volume
	// starts with it, so treating it as a root would refuse the whole drive.
	return /^[a-z]:$/.test(root);
}

function volatileRoots(): string[] {
	const roots = VOLATILE_ROOTS.map(normalizeVolatilePath);
	const tmp = normalizeVolatilePath(tmpdir());
	// A TMPDIR of "/" (or a Windows drive root) would make every absolute
	// path volatile; guard the degenerate case.
	if (tmp && !isDegenerateRoot(tmp) && !roots.includes(tmp)) roots.push(tmp);
	return roots;
}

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

/** Expand a leading `~` the way git does for `worktree.dir`. `~/x` means the home
 * dir; a bare `~` means home itself. Without this, `~/trees` became a literal
 * `~/trees` directory inside the repo. A `~` with no known home is left alone so
 * the volatile and absolute checks still see something sane. */
function expandHome(value: string | undefined, probe: PlacementProbe): string | null | undefined {
	if (value === undefined) return undefined;
	if (value !== "~" && !value.startsWith("~/")) return value;
	// With no known home there is nothing correct to expand to. Returning the raw
	// value would create a literal `~` directory inside the repo — the exact bug this
	// function exists to prevent — so null marks it unexpandable and the caller
	// refuses.
	if (probe.home === null) return null;
	return value === "~" ? probe.home : probe.join(probe.home, value.slice(2));
}

/** True when the caller named an explicit directory that is NOT on volatile
 * storage. Used to let a durable override rescue a repo that itself sits in /tmp. */
function isDurableExplicitOverride(input: PlacementInput, probe: PlacementProbe): boolean {
	const explicit = expandHome(input.explicitDir?.trim(), probe);
	if (!explicit) return false;
	const dir = explicit.startsWith("/") ? explicit : probe.join(input.root, explicit);
	return !isVolatilePath(dir);
}

export function isVolatilePath(dir: string): boolean {
	const d = normalizeVolatilePath(dir);
	return volatileRoots().some((root) => d === root || d.startsWith(`${root}/`));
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
	/** Step 1 value, already resolved by the caller: `git config worktree.dir`.
	 * The caller reads config because that needs a git runner; keeping it an input
	 * keeps this function pure. A project AGENTS.md is NOT read here — an agent may
	 * honour its own wording, but this ladder only understands git config. */
	explicitDir?: string | null;
	probe: PlacementProbe;
	/** Decide where a tree WOULD go without claiming anything. The plan path runs
	 * before any claim, and on the fallback branch claiming means creating a
	 * directory and writing a marker under `$HOME` — a plan must not touch the
	 * operator's filesystem to answer "which path would this use?". With `preview`,
	 * an unclaimed base is reported as the answer and nothing is written. */
	preview?: boolean;
};

/** Resolve where a new worktree belongs.
 *
 * Ladder:
 *   1. explicit override (`git config worktree.dir`), used verbatim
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
	// A volatile repo is only a problem if the tree would land in volatile storage
	// too. An explicit override pointing somewhere durable is the one legitimate
	// escape hatch (a checkout under /tmp whose work must survive, pinned to a real
	// disk), so it is allowed to answer first; every other step is then checked
	// against the volatile rule below.
	if (isVolatilePath(root) && !isDurableExplicitOverride(input, probe)) {
		return {
			ok: false,
			reason: `repo root ${root} is in volatile storage; a durable worktree needs a repo on persistent storage`,
		};
	}

	// Step 1: an explicit preference beats every inferred rule.
	const explicit = expandHome(input.explicitDir?.trim(), probe);
	if (explicit === null) {
		return {
			ok: false,
			reason: `worktree.dir is ${JSON.stringify(input.explicitDir)} but no home directory is known, so ~ cannot be expanded`,
		};
	}
	if (explicit) {
		const dir = explicit.startsWith("/") ? explicit : probe.join(root, explicit);
		if (isVolatilePath(dir)) {
			return {
				ok: false,
				reason: `worktree.dir points at volatile storage (${dir}); durable worktrees must not live in ${volatileRoots().join(", ")}`,
			};
		}
		return {
			ok: true,
			placement: { dir, step: "explicit", reason: "explicit override (git config worktree.dir)" },
		};
	}

	// Step 2: an existing in-repo worktrees dir is the established convention.
	for (const name of EXISTING_WORKTREE_DIRS) {
		const dir = probe.join(root, name);
		if (probe.isDir(dir)) {
			return { ok: true, placement: { dir, step: "existing", reason: `existing worktrees dir ${name}` } };
		}
	}
	// The spec says "any name", which a fixed list cannot honour — though the name
	// must still read as a worktrees container (`isWorktreesLikeDir`), not literally
	// any dir. One `readdir` of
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
	// `disambiguate` can exhaust its candidate names; that is still a refusal, not an
	// exception, because the ladder promises to report rather than throw.
	let dir: string;
	try {
		dir = disambiguate(base, root, probe, input.preview === true);
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	return {
		ok: true,
		placement: { dir, step: "global-fallback", reason: "repo root not writable" },
	};
}

/** Two repos can share a basename. Each candidate directory is CLAIMED with a
 * `${OWNERSHIP_MARKER}` marker that records which root owns it, and a candidate is only accepted
 * when it is free or already owned by the same root. That makes aliasing
 * impossible by construction: the digest in the name is for readability, not the
 * separation mechanism, so a hash collision just means the probe moves on to the
 * next suffix rather than silently sharing a directory. */
function disambiguate(base: string, root: string, probe: PlacementProbe, preview = false): string {
	const owned = (candidate: string): "free" | "mine" | "taken" => {
		const owner = probe.readFile(`${candidate}/${OWNERSHIP_MARKER}`);
		if (owner === null) return "free";
		return owner === root ? "mine" : "taken";
	};
	const claim = (candidate: string): boolean => {
		try {
			probe.mkdirp(candidate);
			// Exclusive create: the winner is decided by the filesystem, so two roots
			// racing on one base cannot both come away thinking they own it.
			probe.writeFileExclusive(`${candidate}/${OWNERSHIP_MARKER}`, root);
			return true;
		} catch {
			return false;
		}
	};

	// The plain name is preferred, then a readable parent+digest suffix, then a
	// counter — each verified by marker, so a digest collision costs one name, not
	// the fallback. The scan is bounded because an unbounded loop that keeps losing
	// claims would spin forever; the cap is far above any real repo count and is
	// reported as a refusal rather than a silent alias.
	const parent = sanitizeSegment(probe.basename(probe.dirname(root)), "root");
	const first = owned(base);
	if (first === "mine") return base;
	if (first === "free" && (preview || claim(base))) return base;
	for (let attempt = 0; attempt < MAX_FALLBACK_ATTEMPTS; attempt += 1) {
		const tag = attempt === 0 ? `${parent}-${rootDigest(root)}` : `${parent}-${rootDigest(root)}-${attempt}`;
		const candidate = `${base}--${tag}`;
		const state = owned(candidate);
		if (state === "mine") return candidate;
		if (state === "taken") continue;
		if (preview || claim(candidate)) return candidate;
		// A failed claim is a lost race, not a licence to share: try the next name.
	}
	throw new PlacementError(
		`no free worktree directory under ${base} after ${MAX_FALLBACK_ATTEMPTS} names: every candidate is claimed by another repository`,
	);
}

/** How many suffixed names to try before giving up. Far above any plausible number
 * of repos sharing one basename; exists so a pathological claim-losing loop cannot
 * spin forever. Exhausting it is a refusal, never a shared directory. */
const MAX_FALLBACK_ATTEMPTS = 64;

/** Ownership marker filename. It must be a name NO worktree directory can take.
 * The dir name comes from a flattened slug: the slug charset is
 * `[a-zA-Z0-9._-]` (plus `/`, flattened to `+`), so the reachable dir names are
 * `[a-zA-Z0-9._-+]`. A `:` appears in neither set, which is what makes this
 * genuinely unreachable — `.root` was legal, and `.root+owner` was reachable as
 * the flatten of slug `.root/owner`. */
export const OWNERSHIP_MARKER = ".owner:root";

/** A refusal the ladder cannot express as a candidate, raised only when the names
 * a caller could use are exhausted. Callers convert it to a normal refusal. */
export class PlacementError extends Error {}

/** Stable short digest of a root path. Only a naming aid — ownership is decided by
 * the ownership marker, so two roots that hash alike still get separate dirs. */
function rootDigest(root: string): string {
	let hash = 0;
	for (let i = 0; i < root.length; i += 1) {
		hash = (hash * 31 + root.charCodeAt(i)) | 0;
	}
	return (hash >>> 0).toString(36).slice(0, 6);
}
