// runner-sdk.ts — make the host SDK resolvable from disk for the runner child.
//
// Pi loads extensions through jiti with the host packages
// (`@earendil-works/*`) aliased IN MEMORY, so an extension's own
// `import "@earendil-works/pi-coding-agent"` resolves without any
// node_modules entry. The runner child is a SEPARATE process (`node
// runner.ts`, spawned by the dispatch path) and inherits none of that
// in-memory alias: it resolves bare specifiers by walking `node_modules` up
// from runner.ts, so without an on-disk entry it dies at startup with
// ERR_MODULE_NOT_FOUND.
//
// The fix must not become a second physical copy of the SDK: the packages
// are peerDependencies precisely because a copy "can bypass Pi's extension
// module mapping and create duplicate registries"
// (package.json `//peerDependencies`; extensions/CODING_STANDARDS.md §4).
// A symlink is an ALIAS, not a copy — the child resolves the very files Pi
// is running — so it keeps the single-module invariant while still giving
// the child something to find.
//
// Where the target lives: Pi's own launcher (`~/.pi/agent/bin/pi`) computes
// `<install root>/releases/<current-version>/node_modules/...` from
// `<install root>/current-version` and exports `PI_MANAGED_INSTALL_ROOT`.
// This module mirrors exactly that layout (`releases-v1`, declared in
// `managed-install.json`), reading the version at each dispatch so the links
// track the running Pi across `pi update` instead of pinning a path that
// goes stale.
//
// Fail-safe by construction: a missing install root, an unrecognised layout,
// or an unreadable version is a NO-OP. Dev checkouts (real packages from
// `bun install`) and npm/Nix installs (real peer copies) are left untouched,
// because a real directory at the destination is never replaced.

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalEscapes } from "../ui/terminal-escapes.ts";

/** Reason strings reach `ctx.ui.notify`, which is a terminal, and `version`,
 * `layout` and directory entries come from files and listings a managed
 * install controls. Strip escapes and fold to one line so they cannot drive
 * the terminal or forge extra lines. */
function safeText(value: string): string {
	return stripTerminalEscapes(value).replace(/\s+/g, " ").trim();
}

/** The only managed-install layout this module understands. A different
 * layout means the on-disk shape changed and guessing would be worse than
 * doing nothing. */
const SUPPORTED_LAYOUT = "releases-v1";

/** The package-manager layout marker written by Pi's managed installer. */
const MANAGED_MARKER = "managed-install.json";

/** The marker fields a managed install must carry. A marker that is present
 * but incomplete names an install this module does not understand, so it is
 * not treated as "no opinion". */
const MANAGED_MARKER_KIND = "pi-managed-install";
const MANAGED_MARKER_SCHEMA = 1;

/** Same charset the launcher validates before interpolating the version
 * into a path, so a corrupt version file can never escape the releases
 * directory. The launcher also rejects the relative path segments `.` and
 * `..`; this regex must do the same, because `path.join(root, "releases",
 * "..")` resolves OUTSIDE `releases` while still matching the charset. */
const VERSION_RE = /^(?!\.{1,2}$)[0-9A-Za-z._+-]+$/;

/** The `@earendil-works` scope directory the child imports from. */
const SDK_SCOPE = "@earendil-works";

export interface EnsureSdkLinksResult {
	/** True when the links are in place (or were already correct). */
	ok: boolean;
	/** Why the ensure was skipped or failed, when `ok` is false. */
	reason?: string;
	/** The version the links target, when known. */
	version?: string;
	/** Entries created or repointed on this call. */
	linked?: string[];
	/** Entries left alone because they were already a real directory or a
	 * correct symlink. */
	kept?: string[];
	/** Managed aliases removed because the current release no longer ships
	 * that package. */
	removed?: string[];
}

/** The repository/package root that owns `node_modules`: three levels above
 * this module (`subagents/` → `task-orchestrator/` → `extensions/` → root). */
export function packageRoot(): string {
	return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
}

/** Read the managed layout marker, best-effort. Absent means "no opinion"
 * (the launcher itself does not require it); a present-but-different layout
 * is what makes us refuse.
 *
 * Returns the layout string when the marker is valid, `null` when there is
 * no marker at all, and the empty string when a marker EXISTS but does not
 * describe a managed install this module understands. An empty string is
 * different from `null` on purpose: "no marker" may still be a valid
 * install, but "malformed marker" is an unrecognized install and must
 * no-op. */
function managedLayout(managedRoot: string): string | null {
	const marker = path.join(managedRoot, MANAGED_MARKER);
	if (!existsSync(marker)) return null;
	try {
		const parsed = JSON.parse(readFileSync(marker, "utf8")) as {
			kind?: unknown;
			schemaVersion?: unknown;
			layout?: unknown;
		};
		if (parsed.kind !== MANAGED_MARKER_KIND) return "";
		if (parsed.schemaVersion !== MANAGED_MARKER_SCHEMA) return "";
		if (typeof parsed.layout !== "string") return "";
		return parsed.layout;
	} catch {
		return "";
	}
}

function isSymlink(target: string): boolean {
	try {
		return lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

function entryNames(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/**
 * Ensure `<packageRoot>/node_modules/@earendil-works/*` aliases the SDK of
 * the running Pi, so the spawned runner child can resolve its imports.
 *
 * Never throws: a failure here only costs a clear ERR_MODULE_NOT_FOUND in
 * the child, and must not block a dispatch that would otherwise work (a dev
 * checkout or npm/Nix install already has the modules on disk).
 */
export function ensureRunnerSdkLinks(
	env: NodeJS.ProcessEnv = process.env,
	root: string = packageRoot(),
): EnsureSdkLinksResult {
	try {
		const managedRoot = env.PI_MANAGED_INSTALL_ROOT;
		if (!managedRoot) return { ok: false, reason: "no PI_MANAGED_INSTALL_ROOT" };

		const layout = managedLayout(managedRoot);
		if (layout !== null && layout !== SUPPORTED_LAYOUT) {
			return { ok: false, reason: `unsupported managed layout: ${safeText(layout || "invalid marker")}` };
		}

		let version: string;
		try {
			version = readFileSync(path.join(managedRoot, "current-version"), "utf8").trim();
		} catch {
			return { ok: false, reason: "no current-version" };
		}
		if (!VERSION_RE.test(version)) return { ok: false, reason: `invalid version: ${safeText(version)}` };

		const source = path.join(managedRoot, "releases", version, "node_modules", SDK_SCOPE);
		if (!existsSync(source)) return { ok: false, reason: `SDK not found at ${safeText(source)}`, version };

		const names = entryNames(source);
		if (names.length === 0) return { ok: false, reason: `no SDK packages at ${safeText(source)}`, version };

		const destination = path.join(root, "node_modules", SDK_SCOPE);
		// A symlinked `node_modules` (or scope dir) is someone's deliberate
		// layout — a pnpm store link, a workspace hoist. Writing through it
		// would create and remove aliases inside the link's target, so refuse
		// rather than follow it.
		for (const parent of [path.join(root, "node_modules"), destination]) {
			if (isSymlink(parent)) {
				return { ok: false, reason: `destination parent is a symlink: ${safeText(parent)}` };
			}
		}
		mkdirSync(destination, { recursive: true });

		const linked: string[] = [];
		const kept: string[] = [];
		const releasesRoot = path.resolve(managedRoot, "releases") + path.sep;
		// A link's stored target is relative to the LINK's directory, not to
		// the process cwd. Resolving it against cwd (as a bare
		// path.resolve(current) does) misjudges a relative user symlink whose
		// text happens to travel under releases/ from wherever we were
		// started, and we would then repoint or unlink their link.
		const pointsIntoReleases = (link: string, stored: string): boolean =>
			path.resolve(path.dirname(link), stored).startsWith(releasesRoot);
		for (const name of names) {
			const target = path.join(source, name);
			const link = path.join(destination, name);
			if (existsSync(link) || isSymlink(link)) {
				if (isSymlink(link)) {
					let current: string | null = null;
					try {
						current = readlinkSync(link);
					} catch {
						current = null;
					}
					if (current === target) {
						kept.push(name);
						continue;
					}
					// Only a link THIS module owns may be repointed: one whose
					// target sits under `<managedRoot>/releases/`. A symlink the
					// user or a workspace manager created points somewhere
					// else on purpose, and rewiring it would silently break
					// their setup — the same reason a real directory is kept.
					if (current !== null && !pointsIntoReleases(link, current)) {
						kept.push(name);
						continue;
					}
					// Stale alias (an earlier Pi version) — repoint it. The new
					// link is created beside the old one and renamed over it,
					// so a failure leaves the old alias intact rather than
					// leaving no alias at all.
					try {
						const temp = link + ".tmp-" + process.pid;
						try {
							rmSync(temp, { force: true });
						} catch {
							// A leftover temp from an earlier run: ignore.
						}
						symlinkSync(target, temp);
						renameSync(temp, link);
						linked.push(name);
					} catch {
						// The alias is gone (or was never replaced) and the
						// child will fail to resolve it. Report the failure
						// instead of claiming success.
						return {
							ok: false,
							reason: `could not repoint ${safeText(name)}`,
							version,
							linked,
							kept,
						};
					}
					continue;
				}
				// A REAL directory is a dev (bun install) or npm/Nix peer copy.
				// Never replace it: the whole point is to avoid a second copy,
				// and this one may be the one the user's setup depends on.
				kept.push(name);
				continue;
			}
			try {
				symlinkSync(target, link);
				linked.push(name);
			} catch {
				// A concurrent dispatch may have won the race; treat EEXIST as
				// already-handled rather than failing the ensure.
				if (!existsSync(link) && !isSymlink(link)) {
					return { ok: false, reason: `could not link ${safeText(name)}`, version, linked, kept };
				}
				kept.push(name);
			}
		}

		// Reconcile aliases this module owns whose package is no longer in the
		// current release. Without this, a package dropped by a later Pi
		// release keeps its old alias and stays resolvable from an SDK that
		// no longer ships it. Only links pointing INTO the managed releases
		// tree are removed: a real directory or a user's own symlink stays.
		const removed: string[] = [];
		for (const name of entryNames(destination)) {
			if (names.includes(name)) continue;
			const link = path.join(destination, name);
			if (!isSymlink(link)) continue;
			let current: string | null = null;
			try {
				current = readlinkSync(link);
			} catch {
				current = null;
			}
			if (current === null) continue;
			if (!pointsIntoReleases(link, current)) continue;
			try {
				// unlinkSync, not rmSync: the entry is a symlink by the guard
				// above, and unlink names that intent. rm would also work here
				// (it does not follow the link), but it is the recursive
				// removal API, so reading it invites the question of whether it
				// follows. unlink cannot.
				unlinkSync(link);
				removed.push(name);
			} catch {
				// Leave it: a stale alias is better than a failed ensure.
			}
		}
		if (removed.length > 0) return { ok: true, version, linked, kept, removed };
		return { ok: true, version, linked, kept };
	} catch (error) {
		// The catch-all is the one reason path that never passed through
		// safeText above: mkdirSync/rename failures quote the destination
		// path, which is built from PI_MANAGED_INSTALL_ROOT and the package
		// root. Sanitise here too, or the "already stripped" claim in
		// subagent.ts is false.
		return { ok: false, reason: safeText(error instanceof Error ? error.message : String(error)) };
	}
}