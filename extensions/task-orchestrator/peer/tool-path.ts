// tool-path.ts
//
// The path a file tool actually writes, resolved the way the SDK resolves it.
//
// Seam: pure. This module knows the SDK's path rules and nothing else: it
// takes the spelling the model wrote and returns the path the file tool
// will touch. It does not touch the disk, does not read configuration, and
// does not decide what may be published.
//
// Why it exists: the SDK's file tools resolve a path before they write it
// (`resolveToCwd` in the SDK's `dist/core/tools/path-utils.js`). The tool
// call, however, keeps the spelling the model wrote. A guard that resolves
// the raw spelling therefore watches a different file than the one the
// tool writes.
//
// Two consequences, both observed on `main`:
//
//   - Two sessions writing the same file with different spellings were
//     not seen as a collision.
//   - `@.config/gh/hosts.yml` resolved to `<cwd>/@.config/gh/hosts.yml`,
//     which the denylist does not match, because it matches on path
//     SEGMENTS and the `@` adds one. The GitHub CLI token file's path
//     reached the shared write log.
//
// The SDK does not export `resolveToCwd`, and its package exports block a
// deep import, so the rules are mirrored here. The mirror is pinned by a
// test that compares it against the SDK's own resolver, so a change in
// either direction fails loudly instead of silently drifting.

import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { posix, win32 } from "node:path";

/** The unicode spaces the SDK folds to a plain space.
 *
 * The set is the SDK's, exactly: it does not include `U+1680`, the
 * ogham space mark. A mirror that folded one more character would still
 * pass a casual comparison and still name a different file. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The path a file tool writes, given the spelling the model wrote.
 *
 * The SDK's file tools call `resolveToCwd`, which resolves with
 * `normalizeUnicodeSpaces` and `stripAtPrefix` on and everything else at
 * its default. This mirrors that call exactly.
 *
 * The `home` and `platform` options exist so the rules can be exercised
 * for a platform other than the one running the test. The SDK's own rules
 * are platform-dependent - it uses the platform's `join` and `resolve` -
 * so the mirror does the same.
 *
 * The SDK throws on a malformed `file://` URL. This does not, because
 * the guards call it on whatever the model wrote, before the tool has
 * run: throwing there would take the extension down on a spelling the
 * tool itself would have rejected. A path the tool cannot write is a
 * path no session is working on, so it resolves to nothing here. */
export function resolveToolPath(
	value: string,
	cwd: string,
	options: { home?: string; platform?: NodeJS.Platform } = {},
): string | undefined {
	const home = options.home ?? homedir();
	const platform = options.platform ?? process.platform;
	const paths = platform === "win32" ? win32 : posix;
	let normalized: string;
	try {
		normalized = normalize(value, {
			normalizeUnicodeSpaces: true,
			stripAtPrefix: true,
			home,
			platform,
		});
	} catch {
		return undefined;
	}
	const base = normalize(cwd, { home, platform });
	return paths.isAbsolute(normalized)
		? paths.resolve(normalized)
		: paths.resolve(base, normalized);
}

/** The SDK's normalization with the file tools' options.
 *
 * Exported for the test that pins the rules. */
export function normalizeToolPath(
	value: string,
	home: string = homedir(),
	platform: NodeJS.Platform = process.platform,
): string {
	return normalize(value, { normalizeUnicodeSpaces: true, stripAtPrefix: true, home, platform });
}

/** The SDK's `normalizePath`, with the options the file tools use. */
function normalize(
	input: string,
	options: {
		normalizeUnicodeSpaces?: boolean;
		stripAtPrefix?: boolean;
		expandTilde?: boolean;
		home: string;
		platform: NodeJS.Platform;
	},
): string {
	const paths = options.platform === "win32" ? win32 : posix;
	let normalized = options.normalizeUnicodeSpaces ? input.replace(UNICODE_SPACES, " ") : input;
	if (options.stripAtPrefix && normalized.startsWith("@")) normalized = normalized.slice(1);
	if (options.platform === "win32") normalized = normalizeWindowsShellPath(normalized);
	if (options.expandTilde ?? true) {
		if (normalized === "~") return options.home;
		if (
			normalized.startsWith("~/") ||
			(options.platform === "win32" && normalized.startsWith("~\\"))
		) {
			return paths.join(options.home, normalized.slice(2));
		}
	}
	if (/^file:\/\//.test(normalized)) {
		// The SDK lets the error out: a malformed `file://` URL is not a
		// path, and turning it into one would publish a file that was
		// never written. The caller decides what to do with the failure.
		//
		// `fileURLToPath` applies the HOST platform's rules, so it is only
		// the SDK's rule when the platform asked for is the platform this
		// runs on. For the other platform the URL is converted by hand, so
		// the `platform` option means what it says instead of being
		// silently ignored for `file://` spellings.
		if (options.platform === process.platform) return fileURLToPath(normalized);
		return fileUrlToPathFor(normalized, options.platform);
	}
	return normalized;
}

/** Convert a `file://` URL to a path for a platform other than this one.
 *
 * `fileURLToPath` cannot be asked for another platform's rules, so the
 * URL is read by hand: the host becomes a UNC prefix on Windows, a drive
 * letter comes from the path's first segment, and the rest is decoded
 * and joined with that platform's separator. */
function fileUrlToPathFor(value: string, platform: NodeJS.Platform): string {
	const paths = platform === "win32" ? win32 : posix;
	const url = new URL(value);
	// A `file://` URL always carries a path, but `file://host` with no
	// path is not one. The SDK throws on it, so this does too.
	if (!url.pathname) throw new TypeError(`Invalid file URL: ${value}`);
	const decoded = decodeURIComponent(url.pathname);
	if (platform === "win32") {
		// `/C:/dir/f.ts` is a drive path; `/dir/f.ts` is a rooted path.
		const drive = decoded.match(/^\/([a-z]):(.*)$/i);
		if (drive) return `${drive[1].toUpperCase()}:${drive[2].replaceAll("/", "\\")}`;
		if (url.hostname) {
			return `\\\\${url.hostname}${decoded.replaceAll("/", "\\")}`;
		}
		return decoded.replaceAll("/", "\\");
	}
	// A POSIX host cannot address another machine's file, so the SDK
	// rejects a URL with a host. The same rule applies here.
	if (url.hostname) throw new TypeError(`File URL host must be "localhost" or empty on linux`);
	return decoded;
}

/** A POSIX path that names a Windows drive, as the SDK rewrites it. */
function normalizeWindowsShellPath(value: string): string {
	if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return value;
	const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return value;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}
