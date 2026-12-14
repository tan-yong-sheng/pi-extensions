// intent.ts
//
// What a peer publishes about the work it is doing right now (ADR-0017).
//
// Seam: pure. This module owns the intent's bounds and the rules that
// decide what it may say. The shape itself lives with the wire shapes in
// protocol.ts, so a registration can carry it without importing this
// module; the shape is re-exported below. Nothing here talks to the peer
// wire, the registry or the UI.
//
// Two rules keep the intent inside what a peer may know (ADR-0017):
//
// - The label is the first line of the assistant's own last text. It is
//   the model's own description of its work, one line, cleaned.
// - The paths are file paths the peer's tools touched. No command, no
//   environment value, no prompt body ever travels with them. The
//   denylist that bounds the collision write log bounds them too
//   (ADR-0017).

import { cleanLine, codePointLength, validTimestamp, type PeerIntent } from "./protocol.ts";
import { assistantStatus } from "./assistant-status.ts";
import { isDeniedPath } from "./denied-path.ts";
import { resolveToolPath } from "./tool-path.ts";
import { isAbsolute } from "node:path";

// The intent's shape lives with the wire shapes in protocol.ts, so the
// registration can carry it without importing this module. It is re-exported
// here, because the bounds and the rules are what this module owns.
export type { PeerIntent } from "./protocol.ts";

/** Longest intent label, in Unicode code points. */
export const INTENT_LABEL_MAX_CHARS = 120;
/** How many paths one intent carries. */
export const INTENT_MAX_PATHS = 5;
/** Longest one path may be. */
export const INTENT_PATH_MAX_CHARS = 200;

/** True when the value carries a control or format character. Such a value
 * is rejected, never rewritten: cleaning a path would name a different
 * file, and a label with a newline would break the one-line listing. */
function hasControlChars(value: string): boolean {
	return /[\p{Cc}\p{Cf}]/u.test(value);
}

/** One path, verbatim, when it may be published: non-empty, bounded, free
 * of control characters. A path is never truncated, never whitespace-
 * collapsed and never otherwise rewritten, because every rewrite names a
 * file the peer did not touch. */
export function cleanPath(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const length = codePointLength(value);
	if (length === 0 || length > INTENT_PATH_MAX_CHARS) return undefined;
	if (hasControlChars(value)) return undefined;
	return value;
}

/** The identity of a path on one platform. macOS and Windows resolve paths
 * case-insensitively, so two spellings of one file must share an intent
 * slot instead of taking two of five. */
export function pathKey(path: string, platform: string = process.platform): string {
	return platform === "darwin" || platform === "win32" ? path.toLowerCase() : path;
}

/** True when the value is a well-formed intent. The label must be a single
 * cleaned line, the paths bounded strings, and the timestamp a real
 * timestamp: a hostile or buggy peer must not push unbounded text into a
 * peer's listing. */
export function validIntent(value: unknown): value is PeerIntent {
	if (!value || typeof value !== "object") return false;
	const intent = value as Partial<PeerIntent>;
	if (typeof intent.label !== "string") return false;
	if (codePointLength(intent.label) === 0) return false;
	if (codePointLength(intent.label) > INTENT_LABEL_MAX_CHARS) return false;
	if (hasControlChars(intent.label)) return false;
	if (!validTimestamp(intent.at)) return false;
	if (intent.paths !== undefined) {
		if (!Array.isArray(intent.paths)) return false;
		if (intent.paths.length > INTENT_MAX_PATHS) return false;
		for (const path of intent.paths) {
			if (cleanPath(path) === undefined) return false;
			// The published paths are absolute (ADR-0017), so a relative
			// one is not a path this peer may publish: it would name a
			// different file on every reader's machine.
			if (!isAbsolute(path)) return false;
		}
	}
	return true;
}

/** Normalize an intent before it is published: one cleaned line label,
 * bounded paths, a real timestamp. A label that cleans away to nothing
 * means "no intent", so the field is dropped rather than published empty. */
export function cleanIntent(intent: PeerIntent): PeerIntent | undefined {
	const label = cleanLine(intent.label, INTENT_LABEL_MAX_CHARS);
	if (!label) return undefined;
	const paths = intent.paths
		?.map((path) => cleanPath(path))
		.filter((path): path is string => path !== undefined)
		.slice(0, INTENT_MAX_PATHS);
	const at = validTimestamp(intent.at) ? intent.at : Date.now();
	return { label, ...(paths && paths.length > 0 ? { paths } : {}), at };
}

/** Paths a peer names, absolute and denied-path free. A denied path is
 * dropped rather than published: the collision guard's denylist decides
 * which paths may leave this machine at all, and the intent obeys the
 * same rule. A relative path is resolved against the session's cwd, so
 * two peers always name the same file the same way. */
export function intentPaths(paths: readonly string[], cwd: string): string[] {
	const seen = new Set<string>();
	const kept: string[] = [];
	for (const path of paths) {
		if (kept.length >= INTENT_MAX_PATHS) break;
		// Rejected, never truncated: a cut path loses the basename the
		// denylist matches on, and publishes a prefix instead.
		const named = cleanPath(path);
		if (!named) continue;
		const absolute = resolveToolPath(named, cwd);
		// A spelling that names no path at all: the SDK's own tool would
		// throw on it, so it names no work.
		if (!absolute) continue;
		// The denylist sees the resolved path, and the published path has
		// to fit the same bound the reader applies: a path that only fits
		// before resolution would make the registration invalid on the
		// other side.
		if (isDeniedPath(absolute)) continue;
		if (!cleanPath(absolute)) continue;
		const key = pathKey(absolute);
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push(absolute);
	}
	return kept;
}

/** The intent for a finished turn: the assistant's one-line status as the
 * label, plus the paths the turn touched. Returns undefined when the
 * assistant said nothing usable - a peer with no intent shows no intent,
 * it does not show an empty one. */
export function turnIntent(
	message: unknown,
	paths: readonly string[],
	at: number,
	cwd: string,
): PeerIntent | undefined {
	const label = cleanLine(assistantStatus(message) ?? "", INTENT_LABEL_MAX_CHARS);
	if (!label) return undefined;
	const kept = intentPaths(paths, cwd);
	return { label, ...(kept.length > 0 ? { paths: kept } : {}), at };
}

/** Whether two intents would publish the same thing. The timestamp is
 * ignored: a turn that says the same words about the same paths is not a
 * change, and rewriting the registration for it would churn a file every
 * peer polls. */
export function sameIntent(left: PeerIntent | undefined, right: PeerIntent | undefined): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	if (left.label !== right.label) return false;
	const a = left.paths ?? [];
	const b = right.paths ?? [];
	if (a.length !== b.length) return false;
	return a.every((path, index) => path === b[index]);
}
