// control-inbox.ts
//
// The control-inbox protocol for task-orchestrator: ONE owner of what a
// steering/follow-up request looks like, how it is validated at the
// boundary, how it is written so a reader never sees a half-written file,
// and how it is consumed exactly once. The parent side (tool actions,
// tickets #99-#101) and the child runner (ticket #97) are the same
// protocol viewed from two ends — they cannot drift because there is one
// definition (spec: docs/specs/subagent-control-channel.md).
//
// Seam: callers learn createControlInbox / submitControlRequest /
// consumeControlInbox / listControlInbox / closeControlInbox. Everything
// else — the lane layout, the request grammar, the temp+rename write,
// the (timestamp, id) ordering, the consumed/rejected bookkeeping, the
// closed marker — stays inside. Pure filesystem work: no Pi SDK, no
// daemon, no model. The inbox lives under bgTasksTmpDir() so it inherits
// that root's ownership/permission hardening (0700, uid check, symlink
// rejection) instead of adding a second state root.
//
// Layout per run (path minted by the parent, injected via PI_AGENT_INBOX):
//   <inbox>/steer/<ts>-<id>.json        mid-run corrections
//   <inbox>/follow-up/<ts>-<id>.json    end-of-run queued work
//   <inbox>/consumed/<kind>/<file>      claimed requests (diagnosis)
//   <inbox>/rejected/<kind>/<file>      refused payloads (diagnosis)
//   <inbox>/CLOSED                      authoritative closed marker
//
// Exactly-once: consumption claims a file by hard-linking it into
// consumed/ then unlinking the lane copy — link(2) fails EEXIST if
// another consumer already claimed it, and any OTHER link(2) failure
// fails the claim rather than falling back to a replacing rename()
// (a stranded pending file is retried next pass; a silently overwritten
// one is lost work). One runner consumes each inbox, so the EEXIST race
// is unreachable in practice; the no-replace property is what matters
// when link(2) itself is unavailable. A request id is additionally
// deduplicated across pending files: the first in (timestamp, id)
// order wins, later duplicates are rejected. A rejected request never
// reaches a session.

import { randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { bgTasksTmpDir } from "../model/task-state.ts";
import { stripTerminalEscapes } from "../ui/terminal-escapes.ts";

export const CONTROL_KINDS = ["steer", "follow-up"] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

/** The directory claimed requests are moved into, for diagnosis. */
export const CONSUMED_DIR = "consumed";

/** The directory rejected requests are moved into, for diagnosis. A request
 * the protocol refuses (a malformed body, a rejected kind) is moved aside
 * here rather than deleted, so it can be diagnosed after the fact. */
export const REJECTED_DIR = "rejected";

// ── Steer outcome wire format (#99) ────────────────────────────────────────
//
// The runner reports each steer it applied (or refused) as ONE stderr line
// carrying this marker, the request id, and the outcome. The parent polls
// `pueue log` for the marker to report queued/handled/refused back to the
// caller — stderr, never stdout, so the JSON event stream the log readers
// parse stays byte-clean. One definition here because both ends of the
// protocol must agree on the format.

export const STEER_LOG_MARKER = "@@task-orchestrator-steer";

export function steerLogLine(requestId: string, outcome: string): string {
	return `${STEER_LOG_MARKER} steer ${requestId} ${outcome}`;
}

// The follow-up lane's marker (#100): same wire shape as the steer marker
// but a distinct marker AND lane word, so a parent's poll for one lane can
// never be satisfied by a line the other lane wrote. The runner emits it
// from the exit drain; the parent parses it with parseFollowUpLogLine.

export const FOLLOW_UP_LOG_MARKER = "@@task-orchestrator-follow-up";

export function followUpLogLine(requestId: string, outcome: string): string {
	return `${FOLLOW_UP_LOG_MARKER} follow-up ${requestId} ${outcome}`;
}

/** One lane's protocol identity: which directory it is, which marker its
 * log lines carry, the lane word those lines use, and how to build one.
 *
 * One definition because the three facts must not drift: the parent polls
 * for a marker, the runner writes lines under a lane word, and both sides
 * read the kind out of the same table. A lane whose marker and lane word
 * disagree would let a steer line satisfy a follow-up poll. */
export type ControlLane = {
	kind: ControlKind;
	marker: string;
	laneWord: string;
	/** Build one outcome line for this lane. */
	logLine: (requestId: string, outcome: string) => string;
};

export const CONTROL_LANES: { readonly [K in ControlKind]: ControlLane } = {
	steer: { kind: "steer", marker: STEER_LOG_MARKER, laneWord: "steer", logLine: steerLogLine },
	"follow-up": { kind: "follow-up", marker: FOLLOW_UP_LOG_MARKER, laneWord: "follow-up", logLine: followUpLogLine },
};

/** Declared bound on the stored (escape-stripped) message body, in UTF-8
 * bytes. Matches the 128 KiB cap recorded in the control-channel research
 * (docs/research/subagent-control-channel.md §4a). */
export const MAX_CONTROL_MESSAGE_BYTES = 128 * 1024;

/** Bound on pending follow-ups per inbox (spec story 21): a misbehaving
 * caller cannot fill a child's queue without limit. The steer lane is
 * unbounded — corrections are not queued work. */
export const MAX_PENDING_FOLLOW_UPS = 20;

/** Request ids double as filename components and dedupe keys, so the
 * alphabet is restricted to filename-safe characters. */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const CLOSED_MARKER = "CLOSED";

/** The inbox's write barrier. `submitControlRequest` publishes a request and
 * `closeControlInbox` publishes the close marker; both hold this lock, so the
 * two operations are ordered: a request either lands entirely before the
 * close (and is drained) or is refused entirely after it. Without the lock
 * the close can slip between the writer's marker check and its rename, which
 * accepts a request into a lane the runner has already finished draining.
 *
 * mkdir(2) is the primitive: it is atomic and exclusive on every filesystem
 * this inbox runs on, and needs no extra dependency. A lock left behind by a
 * killed process is broken after LOCK_STALE_MS.
 *
 * The stale-break is only safe because EVERY critical section that holds
 * this lock is a handful of sub-millisecond filesystem writes. A holder
 * that lasts longer than LOCK_STALE_MS is genuinely gone. That invariant
 * is why the runner must NOT hold the lock across an await that runs a
 * model turn: `agent.continue()` takes seconds to minutes, so a long hold
 * would look stale and the lock would be broken under a live holder. The
 * runner therefore publishes the close marker FIRST and drains after, so
 * the set of requests to drain is fixed before the drain begins. */
const LOCK_DIR = ".lock";
const LOCK_STALE_MS = 1_000;
const LOCK_TIMEOUT_MS = 4_000;
const LOCK_RETRY_MS = 5;

function lockPath(inboxDir: string): string {
	return join(inboxDir, LOCK_DIR);
}

/** Sleep synchronously. The critical sections guarded by the lock are
 * sub-millisecond filesystem writes, and this module is deliberately
 * synchronous (every caller uses it that way); yielding to the event loop
 * would not help because the holder is a different process. */
function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `body` with the inbox write lock held. Returns `body`'s result, or
 * undefined when the lock could not be taken within LOCK_TIMEOUT_MS — a
 * refusal the caller reports, never a hang. A lock older than
 * LOCK_STALE_MS is broken first, so a killed holder cannot wedge the inbox
 * forever (LOCK_TIMEOUT_MS must exceed LOCK_STALE_MS for that to happen
 * before the timeout fires).
 *
 * REENTRANCY: this is NOT reentrant. Calling it while the same process
 * already holds the lock will find its own lock dir, treat it as stale
 * after LOCK_STALE_MS, break it, and take it — silently destroying the
 * outer holder's exclusion. Never nest these calls; the lock is only
 * meant for the two publication steps (write a request, write the marker),
 * and those never nest.
 *
 * `timeoutMs` overrides the default wait. A caller that is on the child's
 * shutdown path passes a short one, so a lock held by another process
 * cannot stretch the shutdown: it fails fast instead. */
function withInboxLock<T>(inboxDir: string, body: () => T, timeoutMs: number = LOCK_TIMEOUT_MS): T | undefined {
	const lock = lockPath(inboxDir);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			mkdirSync(lock, { mode: 0o700 });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// Break a stale lock rather than deadlocking on a dead holder.
			try {
				if (Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS) {
					rmdirSync(lock);
					continue;
				}
			} catch (staleError) {
				// ENOENT: the lock vanished between the stat and the rmdir, so
				// retry immediately and try to take it.
				//
				// Any other failure (a non-empty lock dir, a permission
				// problem) means the stale lock CANNOT be broken. Retrying
				// immediately would spin forever without ever reaching the
				// deadline check, so fall through to it instead: the lock
				// times out and the caller is told the lock was unavailable.
				if ((staleError as NodeJS.ErrnoException).code !== "ENOENT") {
					if (Date.now() >= deadline) return undefined;
					sleepSync(LOCK_RETRY_MS);
				}
				continue;
			}
			if (Date.now() >= deadline) return undefined;
			sleepSync(LOCK_RETRY_MS);
		}
	}
	try {
		return body();
	} finally {
		try {
			rmdirSync(lock);
		} catch {
			// Best-effort: a failed unlock must not mask the body's result.
		}
	}
}

export function controlInboxClosed(inboxDir: string): boolean {
	return existsSync(join(inboxDir, CLOSED_MARKER));
}

export type ControlRequest = {
	kind: ControlKind;
	id: string;
	timestamp: number;
	/** Escape-stripped body — the only form ever stored or delivered. */
	message: string;
};

export type ControlSubmitInput = {
	kind?: unknown;
	message?: unknown;
	id?: unknown;
	timestamp?: unknown;
};

export type ControlSubmitResult =
	| { ok: true; request: ControlRequest }
	| { ok: false; reason: string };

export type ControlRejection = {
	/** Lane the refused file was found in. */
	kind: ControlKind;
	/** File name inside the lane directory. */
	name: string;
	reason: string;
};

export type ControlInboxResult = {
	/** Valid requests in consumption order: (timestamp, then id). */
	requests: ControlRequest[];
	/** Payloads refused at the boundary, each with a stated reason. Only
	 * reported once their file has actually moved into rejected/. */
	rejected: ControlRejection[];
	/** Payloads whose claim into rejected/ failed on this pass. They stay
	 * in the live lane (not consumed, not reported as rejected) and are
	 * retried next scan. Absent when every move succeeded, so a caller
	 * that only cares about fresh rejections is not flooded by a stuck
	 * file. */
	moveFailed?: ControlRejection[];
};

type ScanEntry = {
	kind: ControlKind;
	name: string;
	path: string;
	request?: ControlRequest;
	reason?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate an unknown payload against the request grammar. `lane`, when
 * given, additionally requires the declared kind to match the directory
 * the file was found in — a request is never ambiguous about its lane. */
function parseRequest(value: unknown, lane?: ControlKind): { ok: true; request: ControlRequest } | { ok: false; reason: string } {
	if (!isRecord(value)) return { ok: false, reason: "request payload is not an object" };
	const kind = value.kind;
	if (typeof kind !== "string" || !(CONTROL_KINDS as readonly string[]).includes(kind)) {
		return { ok: false, reason: `unknown request kind: ${String(kind)}` };
	}
	if (lane !== undefined && kind !== lane) {
		return { ok: false, reason: `request kind does not match inbox lane: ${kind} in ${lane}` };
	}
	const rawMessage = value.message;
	if (typeof rawMessage !== "string") return { ok: false, reason: "message is not a string" };
	const message = stripTerminalEscapes(rawMessage);
	if (message.trim() === "") return { ok: false, reason: "message is empty" };
	if (new TextEncoder().encode(message).length > MAX_CONTROL_MESSAGE_BYTES) {
		return { ok: false, reason: `message exceeds ${MAX_CONTROL_MESSAGE_BYTES} byte limit` };
	}
	const id = value.id;
	if (typeof id !== "string" || !REQUEST_ID_PATTERN.test(id)) {
		return { ok: false, reason: "malformed request id" };
	}
	const timestamp = value.timestamp;
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
		return { ok: false, reason: "invalid timestamp" };
	}
	return { ok: true, request: { kind: kind as ControlKind, id, timestamp, message } };
}

function ensureOwnedDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error(`unsafe control-inbox directory (not a real directory): ${dir}`);
	}
	const uid = process.getuid?.();
	if (typeof uid === "number" && stat.uid !== uid) {
		throw new Error(`unsafe control-inbox directory (not owned by uid ${uid}): ${dir}`);
	}
}

/** Create (or verify) an inbox at an explicit path — the form the dispatch
 * side uses once it has minted and recorded the path, and the runner uses
 * when PI_AGENT_INBOX points at an already-created inbox. Throws on an
 * unsafe path (symlink, foreign owner, non-directory). */
export function createControlInboxAt(inboxDir: string): string {
	ensureOwnedDir(inboxDir);
	for (const kind of CONTROL_KINDS) ensureOwnedDir(join(inboxDir, kind));
	ensureOwnedDir(join(inboxDir, CONSUMED_DIR));
	ensureOwnedDir(join(inboxDir, REJECTED_DIR));
	return inboxDir;
}

/** Mint and create the per-run inbox under the extension's single tmp
 * root: `<bgTasksTmpDir()>/<name>.inbox/`. `name` is single-segment
 * sanitized (same rule as prompt temp files) so it cannot escape the
 * root. The spec's path shape is `agent-<sessionHash>-<numericId>`; the
 * caller owns that naming. */
export function createControlInbox(name: string): string {
	const safe = name.replace(/[^\w.-]+/g, "_");
	if (safe === "" || safe === "." || safe === "..") {
		throw new Error(`invalid control-inbox name: ${name}`);
	}
	return createControlInboxAt(join(bgTasksTmpDir(), `${safe}.inbox`));
}

/** Mint a fresh per-run inbox under the extension's single tmp root and
 * return its path. `label` is single-segment sanitized (same rule as
 * createControlInbox) and becomes `<label>.inbox/`; the spec's shape is
 * `agent-<sessionHash>-<numericId>`, which the dispatch side composes —
 * the numeric id is what makes concurrent dispatches collision-free in
 * practice. The mkdir-without-recursive claim makes it exact: EEXIST
 * means another mint already took the name, so a `-<n>` suffix is tried
 * until a free slot exists. The directory is created and verified through
 * createControlInboxAt, so it is immediately usable by submitControlRequest. */
export function mintRunControlInbox(label: string): string {
	const safe = label.replace(/[^\w.-]+/g, "_");
	if (safe === "" || safe === "." || safe === "..") {
		throw new Error(`invalid control-inbox label: ${label}`);
	}
	for (let attempt = 0; attempt < 100; attempt++) {
		const name = attempt === 0 ? safe : `${safe}-${attempt}`;
		const dir = join(bgTasksTmpDir(), `${name}.inbox`);
		try {
			mkdirSync(dir, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		return createControlInboxAt(dir);
	}
	throw new Error(`could not mint a unique control-inbox name for label: ${label}`);
}

function laneDir(inboxDir: string, kind: ControlKind): string {
	return join(inboxDir, kind);
}

function pendingFileCount(dir: string): number {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter(
			(entry) => entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith("."),
		).length;
	} catch {
		return 0;
	}
}

/** How many requests were claimed into the consumed directory of one
 * lane. The protocol module owns that directory's name, so the count
 * lives here too: a caller that counted it elsewhere would re-derive the
 * layout and could drift from it.
 *
 * Counts the files, not the requests: a claimed request is one file, so
 * the two agree. A missing directory counts as zero. */
export function countConsumedFiles(inboxDir: string, kind: ControlKind): number {
	return pendingFileCount(join(inboxDir, CONSUMED_DIR, kind));
}

/** Validate and atomically store one request. Returns the accepted request
 * (with minted id/timestamp when absent and the escape-stripped message)
 * or a refusal with a stated reason. A refused request never reaches a
 * session.
 *
 * `lockTimeoutMs` overrides how long the write lock is awaited before the
 * submit is refused as busy. It exists so a caller on a latency-sensitive
 * path (and a test) does not pay the full default wait; production
 * callers omit it and get the default. */
export function submitControlRequest(inboxDir: string, input: ControlSubmitInput, lockTimeoutMs?: number): ControlSubmitResult {
	if (!isRecord(input)) return { ok: false, reason: "request payload is not an object" };
	if (!existsSync(inboxDir)) return { ok: false, reason: `inbox does not exist: ${inboxDir}` };
	const candidate = {
		kind: input.kind,
		message: input.message,
		id: input.id === undefined ? `req-${randomUUID()}` : input.id,
		timestamp: input.timestamp === undefined ? Date.now() : input.timestamp,
	};
	const parsed = parseRequest(candidate);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const { request } = parsed;
	// The lane directory is created lazily so submit works on an inbox path
	// that was minted but not yet opened; ensureOwnedDir keeps the same
	// symlink/ownership checks as the root — applied to the inbox itself
	// too, so a swapped-in symlink cannot redirect writes outside the tmp
	// root.
	ensureOwnedDir(inboxDir);
	const lane = laneDir(inboxDir, request.kind);
	ensureOwnedDir(lane);
	const fileName = `${request.timestamp}-${request.id}.json`;
	const finalPath = join(lane, fileName);
	const tempPath = join(lane, `.${fileName}.tmp-${randomUUID()}`);
	// Check-and-commit under the inbox lock: closeControlInbox takes the same
	// lock to publish its marker, so the closed check and the rename are one
	// ordered step. A close either happens entirely before this (refused) or
	// entirely after (the request is in the lane and the runner's final pass
	// drains it). Previously the check ran, then the close landed, then the
	// rename put the request into a lane nobody would ever drain.
	return withInboxLock(inboxDir, (): ControlSubmitResult => {
		if (controlInboxClosed(inboxDir)) return { ok: false, reason: "inbox is closed" };
		if (request.kind === "follow-up" && pendingFileCount(lane) >= MAX_PENDING_FOLLOW_UPS) {
			return { ok: false, reason: `follow-up queue is full (${MAX_PENDING_FOLLOW_UPS} pending requests)` };
		}
		// Same id + same timestamp resolves to the same file name: refuse
		// rather than let a retry silently overwrite a different message.
		if (existsSync(finalPath)) return { ok: false, reason: `duplicate request id: ${request.id}` };
		// Atomic write: uniquely-named temp file in the SAME directory, then
		// rename() into place. A reader scanning the lane sees either nothing
		// or the complete file — never a partial one — and dot-prefixed temp
		// names are invisible to the scanner.
		try {
			writeFileSync(tempPath, JSON.stringify(request), { encoding: "utf8", mode: 0o600 });
			renameSync(tempPath, finalPath);
		} catch (error) {
			try {
				unlinkSync(tempPath);
			} catch {
				// Temp cleanup is best-effort; the write already failed.
			}
			throw error;
		}
		return { ok: true, request };
	}, lockTimeoutMs) ?? { ok: false, reason: "control inbox is busy: could not acquire the write lock" };
}

/** Scan both lane directories without touching anything: valid requests
 * in consumption order plus every refused payload with its reason. Shared
 * by consumeControlInbox (which then claims the files) and
 * listControlInbox (read-only, for the status surface). */
function scanInbox(inboxDir: string, kinds: readonly ControlKind[] = CONTROL_KINDS): { ordered: ScanEntry[]; rejected: ScanEntry[] } {
	const entries: ScanEntry[] = [];
	for (const kind of kinds) {
		const dir = laneDir(inboxDir, kind);
		let dirents;
		try {
			dirents = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue; // Lane absent: nothing pending there.
		}
		for (const dirent of dirents) {
			if (!dirent.isFile() || !dirent.name.endsWith(".json") || dirent.name.startsWith(".")) continue;
			const path = join(dir, dirent.name);
			const entry: ScanEntry = { kind, name: dirent.name, path };
			let raw: string;
			try {
				raw = readFileSync(path, "utf8");
			} catch {
				entry.reason = "request file is unreadable or vanished";
				entries.push(entry);
				continue;
			}
			try {
				const parsed = parseRequest(JSON.parse(raw), kind);
				if (parsed.ok) entry.request = parsed.request;
				else entry.reason = parsed.reason;
			} catch {
				entry.reason = "request file is not valid JSON";
			}
			entries.push(entry);
		}
	}
	const rejected = entries.filter((entry) => entry.reason !== undefined);
	const valid = entries
		.filter((entry) => entry.request !== undefined)
		.sort((a, b) => {
			const ra = a.request!;
			const rb = b.request!;
			return ra.timestamp - rb.timestamp || (ra.id < rb.id ? -1 : ra.id > rb.id ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		});
	// Exactly-once per request id across pending files: the first in
	// consumption order wins; later duplicates are refused, never applied.
	const seen = new Set<string>();
	const ordered: ScanEntry[] = [];
	for (const entry of valid) {
		const id = entry.request!.id;
		if (seen.has(id)) {
			rejected.push({ ...entry, request: undefined, reason: `duplicate request id: ${id}` });
			continue;
		}
		seen.add(id);
		ordered.push(entry);
	}
	rejected.sort((a, b) => {
		const ka = `${a.kind}/${a.name}`;
		const kb = `${b.kind}/${b.name}`;
		return ka < kb ? -1 : ka > kb ? 1 : 0;
	});
	return { ordered, rejected };
}

type ClaimResult = "moved" | "exists" | "error";

/** Atomically claim `src` into `destDir` via hard-link + unlink: link(2)
 * fails EEXIST when another consumer already claimed the same name, which
 * is what makes consumption exactly-once even with two readers. Returns
 * "exists" for an already-claimed name and "error" for any other failure
 * (the source is left in place either way). */
function claimFile(src: string, destDir: string, name: string): ClaimResult {
	mkdirSync(destDir, { recursive: true, mode: 0o700 });
	const dest = join(destDir, name);
	try {
		linkSync(src, dest);
	} catch (error) {
		// link(2) + EEXIST is the ONLY no-replace claim primitive. A
		// non-EEXIST failure means the claim could not be made atomically
		// (link unavailable on this filesystem, perms, ...). Fail the claim
		// and leave the source pending for the next pass rather than fall
		// back to rename(), which would silently overwrite an existing
		// destination and break the exactly-once invariant.
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
		return "error";
	}
	try {
		unlinkSync(src);
		return "moved";
	} catch {
		// Never leave the request in two places: drop the claim copy so the
		// lane file remains the single pending truth and is retried later.
		try {
			unlinkSync(dest);
		} catch {
			// Best-effort; a stray consumed/ copy is inert (never re-read).
		}
		return "error";
	}
}

/** Consume pending requests: valid ones are claimed into
 * consumed/<kind>/ and returned in (timestamp, id) order; refused
 * payloads are moved into rejected/<kind>/ and reported with reasons.
 * Reading the same inbox twice never yields the same request twice.
 *
 * `kinds` narrows the drain to specific lanes — the steer watch (#99)
 * consumes only `steer` so a follow-up queued for the exit drain (#100)
 * is never claimed early and stranded in consumed/. */
export function consumeControlInbox(inboxDir: string, kinds?: readonly ControlKind[]): ControlInboxResult {
	if (!existsSync(inboxDir)) return { requests: [], rejected: [] };
	const { ordered, rejected } = scanInbox(inboxDir, kinds);
	const requests: ControlRequest[] = [];
	for (const entry of ordered) {
		if (claimFile(entry.path, join(inboxDir, CONSUMED_DIR, entry.kind), entry.name) === "moved") {
			requests.push(entry.request!);
		}
		// "exists"/"error": another consumer claimed it, or the move failed
		// and the file stays pending for the next pass. Either way this
		// consume does not deliver it — at-most-once holds.
	}
	const rejections: ControlRejection[] = [];
	const moveFailed: ControlRejection[] = [];
	for (const entry of rejected) {
		const rejection: ControlRejection = { kind: entry.kind, name: entry.name, reason: entry.reason! };
		if (claimFile(entry.path, join(inboxDir, REJECTED_DIR, entry.kind), entry.name) === "moved") {
			rejections.push(rejection);
		} else {
			// The payload could not be moved aside: it stays in the live lane.
			// Report the transport failure distinctly so it is not re-reported
			// as a fresh rejection on every scan (an unbounded retry loop).
			moveFailed.push(rejection);
		}
	}
	const result: ControlInboxResult = { requests, rejected: rejections };
	if (moveFailed.length > 0) result.moveFailed = moveFailed;
	return result;
}

/** Read-only view of the inbox for the status surface: same ordering and
 * same rejection reasons as consumeControlInbox, but nothing is claimed
 * or moved, so a later consume still yields every pending request. */
export function listControlInbox(inboxDir: string): ControlInboxResult {
	if (!existsSync(inboxDir)) return { requests: [], rejected: [] };
	const { ordered, rejected } = scanInbox(inboxDir);
	return {
		requests: ordered.map((entry) => entry.request!),
		rejected: rejected.map((entry) => ({ kind: entry.kind, name: entry.name, reason: entry.reason! })),
	};
}

/** Mark the inbox closed: the runner calls this while shutting down so a
 * request written into the exit race is refused with a reason instead of
 * being silently dropped. Already-accepted requests still drain through
 * consumeControlInbox.
 *
 * Takes the inbox lock, so the marker is published as one ordered step
 * against in-flight writers: a writer whose check-and-rename already
 * committed is in a lane the runner drains, and a writer that takes the
 * lock afterwards sees the marker and is refused.
 *
 * `lockTimeoutMs` overrides how long the lock is awaited before the close
 * fails loudly; production callers omit it and get the default. */
export function closeControlInbox(inboxDir: string, lockTimeoutMs?: number): void {
	ensureOwnedDir(inboxDir);
	const effectiveTimeoutMs = lockTimeoutMs ?? LOCK_TIMEOUT_MS;
	const published = withInboxLock(
		inboxDir,
		(): boolean => {
			writeFileSync(join(inboxDir, CLOSED_MARKER), "", { encoding: "utf8", mode: 0o600 });
			return true;
		},
		lockTimeoutMs,
	);
	// undefined means the lock could not be taken within LOCK_TIMEOUT_MS: the
	// marker was NOT written. Reporting a close that never happened would let
	// a later submit be accepted into a lane nobody drains, so the failure is
	// reported to the caller instead of being swallowed.
	if (published !== true) {
		throw new Error(`control inbox could not be closed: the inbox lock was held by another process for more than ${effectiveTimeoutMs}ms`);
	}
}

/** Close the inbox ONLY IF no request is pending, and do the check and the
 * marker publication as one atomic step under the inbox lock.
 *
 * This is what the runner's final drain needs. The drain itself runs
 * lock-free (a model turn takes seconds to minutes, and the lock's
 * stale-break would tear it down under a live holder). But the drain must
 * not leave a window between "the lane is empty" and "the inbox is closed"
 * — a request landing in that window would be accepted into a lane nobody
 * will ever read again, and the user was told it was accepted.
 *
 * So the last step re-checks the lanes and publishes the marker while
 * holding the lock: a submit either committed before (the re-check sees it
 * and the close is refused, so the runner drains it and tries again) or it
 * commits after (the marker is already there and the submit is refused).
 * There is no interleaving that strands an accepted request.
 *
 * Returns true when the inbox is now closed, false when a pending request
 * was found (the caller must drain it and call again), and undefined when
 * the inbox lock could not be taken at all. The third case is distinct on
 * purpose: a pending request means "drain and retry", but a busy lock means
 * "nothing is known yet" — retrying that in a tight loop would spin
 * forever, so the caller must treat it as a failure to close. */
export function closeControlInboxIfEmpty(inboxDir: string, lockTimeoutMs?: number): boolean | undefined {
	if (!existsSync(inboxDir)) return false;
	const closed = withInboxLock(
		inboxDir,
		(): boolean => {
			// Re-check the lanes under the lock. A submit that committed before
			// the lock is visible here; one that commits after is refused by
			// the marker published below.
			const { requests } = listControlInbox(inboxDir);
			if (requests.length > 0) return false;
			writeFileSync(join(inboxDir, CLOSED_MARKER), "", { encoding: "utf8", mode: 0o600 });
			return true;
		},
		lockTimeoutMs,
	);
	// undefined means the lock could not be taken: not closed, and the
	// caller retries rather than assuming the inbox is safe.
	return closed;
}
