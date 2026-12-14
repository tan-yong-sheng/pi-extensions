// denied-path.ts
//
// The paths that must never reach a shared log (ADR-0013).
//
// Seam: pure. The denylist is a module constant - no configuration, no
// environment variable. It is a sample of well-known secret homes and
// file names, not a guarantee: a credential file with an unrecognized
// name still reaches the log.
//
// It lives apart from the collision guard so another surface - the peer
// intent - can filter with it without pulling the collision guard, and
// the registry, along. The collision guard re-exports it, so its callers
// are unaffected.




/** Path fragments whose contents must never reach a shared log. */
const DENIED_PATH_SEGMENTS = [
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".password-store",
	".docker",
];

/** Locations that must never reach a shared log: a directory, and the file
 * inside it. The directory follows the filesystem's case rules, like a
 * denied segment; the file name folds everywhere, like a denied file name.
 * Both are written as segments, so the match is a segment match and not a
 * substring match - a substring match would find the home inside a longer
 * name, and would fold text the filesystem keeps. */
const DENIED_PATH_FRAGMENTS: Array<{ dir: string[]; file: string }> = [
	{ dir: [".config", "gcloud"], file: "" },
	{ dir: [".config", "gh"], file: "hosts.yml" },
	{ dir: [".docker"], file: "config.json" },
];

/** File names that must never reach a shared log. */
const DENIED_FILE_NAMES = [
	"shadow",
	"passwd",
	"sudoers",
	"credentials",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	".git-credentials",
	".netrc",
	".npmrc",
	".pypirc",
	".pgpass",
	"terraform.tfstate",
];

const DENIED_FILE_SUFFIXES = [
	".env",
	".pem",
	".key",
	".p12",
	".pfx",
	".keystore",
	".jks",
	".ovpn",
	".tfstate",
	"_credentials.json",
];

/** True when the platform resolves paths case-insensitively. macOS and
 * Windows do; Linux does not. */
function caseInsensitive(platform: NodeJS.Platform): boolean {
	return platform === "darwin" || platform === "win32";
}

/** The file name a path ends in, for both separator styles.
 *
 * `basename` splits on the platform's separator only, so on Linux
 * `keys\id_rsa` reads as one name and the file-name rules miss it. The
 * segments are split on both separators anyway, so the name is the
 * last of them - and the last non-empty one, so a trailing separator
 * does not hide the name behind it. */
function fileName(path: string): string {
	const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
	return parts.length > 0 ? parts[parts.length - 1] : "";
}

/** True when the path must never be published to peers.
 *
 * A SEGMENT is a directory name, so its case follows the filesystem: on
 * macOS and Windows `.SSH` is the same home as `.ssh` and is denied, and
 * on Linux it is a different directory and is not. That is the same
 * platform policy `pathKey` uses to decide whether two paths are one
 * file.
 *
 * A FILE name and a suffix are matched against the denylist's own
 * entries, lowercased unconditionally: `.ENV` is a secret file wherever
 * it lives, so denying it on a case-sensitive filesystem costs one
 * ordinary file and buying one fewer leak. */
export function isDeniedPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
	const segments = path.split(/[\\/]/);
	const folded = caseInsensitive(platform);
	const segmentDenied = (segment: string): boolean =>
		DENIED_PATH_SEGMENTS.includes(folded ? segment.toLowerCase() : segment);
	if (segments.some(segmentDenied)) return true;
	// The credential homes are matched as SEGMENTS: the directory parts
	// must be whole segments, in order, and the file name is the segment
	// that follows them. Each part keeps the case the filesystem would
	// use - the directory folds only where the platform folds, the file
	// name folds everywhere.
	const fragmentDenied = ({ dir, file }: { dir: string[]; file: string }): boolean => {
		for (let start = 0; start + dir.length <= segments.length; start += 1) {
			const matches = dir.every((part, offset) => {
				const segment = segments[start + offset];
				return folded ? segment.toLowerCase() === part : segment === part;
			});
			if (!matches) continue;
			if (file === "") return true;
			const after = segments[start + dir.length];
			if (after === undefined || after.toLowerCase() !== file) continue;
			// The credential FILE, not a directory that happens to carry
			// its name: the segment has to end the path.
			if (segments.slice(start + dir.length + 1).some((segment) => segment.length > 0)) continue;
			return true;
		}
		return false;
	};
	if (DENIED_PATH_FRAGMENTS.some(fragmentDenied)) return true;
	const name = fileName(path).toLowerCase();
	if (DENIED_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
	// ".env", ".env.local", ".env.production" — every dotfile variant.
	if (name === ".env" || name.startsWith(".env.")) return true;
	// A denied file NAME matches the file itself, not a directory that
	// happens to carry the name: `credentials` as a directory is
	// ordinary, and only the file is secret.
	if (DENIED_FILE_NAMES.some((denied) => name === denied || name.startsWith(`${denied}.`))) return true;
	return false;
}
