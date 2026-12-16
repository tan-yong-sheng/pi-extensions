// peer/inbound-ledger.ts
//
// Receiver-side at-least-once ledger for inbound peer messages.
//
// Pi 1.7.0 delivers a custom `pi.sendMessage(..., { deliverAs: "followUp" })`
// through the agent-core follow-up queue while the agent is streaming.
// `AgentSession.clearQueue()` — Escape, the dequeue key, tree navigation,
// or a compaction-queue restore — destroys that queue without a return
// value or an event, so the message never reaches the session transcript
// while the sender already holds a "queued" receipt and never retries.
//
// The ledger records every submitted peer message so the host can confirm
// delivery from the session entries. Only an aborted settle with no
// transcript entry is treated as a drop: a normal settle leaves unconfirmed
// records alone, because a follow-up message queued after the final poll is
// still pending for a later run and re-injecting it would duplicate it.
//
// The store is file-backed so a reload neither loses an inflight record nor
// re-injects a message the transcript already confirms.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Re-injections allowed per message before it is declared dropped. */
export const INBOUND_MAX_ATTEMPTS = 3;
/** How long an inflight record survives undelivered, and how long a dropped
 * record is kept as a visible terminal outcome. */
export const INBOUND_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface InboundRecord {
	messageId: string;
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
	sentAt: number;
	attempts: number;
	lastAttemptAt: number;
	notedAt: number;
	state: "inflight" | "dropped";
	dropReason?: string;
	/** When the record was declared dropped; absent while inflight. */
	droppedAt?: number;
}

export type NewInboundRecord = Omit<InboundRecord, "attempts" | "lastAttemptAt" | "notedAt" | "state" | "dropReason" | "droppedAt">;

export interface InboundLedger {
	/**
	 * Record a submission. Returns true when this call created the record,
	 * false when one was already stored (an inflight duplicate or a retry
	 * that reopened a dropped record — both refresh the stored payload to
	 * the sender's latest, but keep the original age and retry budget).
	 * Throws when the write fails, so a caller never sends a message it
	 * cannot reconcile, and when the record's details do not carry the
	 * messageId the load-time validator requires.
	 */
	note(record: NewInboundRecord): boolean;
	/** Remove a record outright, e.g. when the send it describes failed. */
	remove(messageId: string): void;
	/** Inflight records, oldest first. */
	inflight(): InboundRecord[];
	/** Records declared dropped, oldest first. */
	dropped(): InboundRecord[];
	/**
	 * Confirm delivery for the given message ids (found in the session
	 * transcript). Returns the ids that were removed.
	 */
	confirm(messageIds: ReadonlySet<string>): string[];
	/** Count one re-injection attempt. */
	recordAttempt(messageId: string, now?: number): void;
	/** Declare a message undeliverable. */
	markDropped(messageId: string, reason: string): void;
	/**
	 * Expire inflight records past the retention age.
	 *
	 * An inflight record becomes a visible dropped terminal state rather than
	 * being deleted, so an undelivered message is never silently lost. The
	 * ids in `exclude` stay inflight: a message that reached the transcript
	 * must not expire just because the process died before it settled.
	 */
	expireInflight(
		maxAgeMs?: number,
		at?: number,
		exclude?: ReadonlySet<string>,
	): { expired: string[] };
	/** Remove terminal records once they have been terminal for the whole
	 * age, so their files do not accumulate. */
	reclaimDropped(maxAgeMs?: number, at?: number): number;
}

interface LedgerFile {
	version: 1;
	sessionId: string;
	records: InboundRecord[];
}

function isRecord(value: unknown): value is InboundRecord {
	if (typeof value !== "object" || value === null) return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.messageId === "string" &&
		typeof r.customType === "string" &&
		typeof r.content === "string" &&
		typeof r.display === "boolean" &&
		typeof r.sentAt === "number" &&
		typeof r.attempts === "number" &&
		typeof r.lastAttemptAt === "number" &&
		typeof r.notedAt === "number" &&
		(r.state === "inflight" ||
			(r.state === "dropped" &&
				typeof r.droppedAt === "number" &&
				typeof r.dropReason === "string")) &&
		// The persisted details carry the message identity the transcript
		// scan matches on; a row without it can never be confirmed.
		typeof r.details === "object" &&
		r.details !== null &&
		typeof (r.details as Record<string, unknown>).messageId === "string" &&
		(r.details as Record<string, unknown>).messageId === r.messageId
	);
}

export function inboundLedgerPath(agentDir: string, sessionId: string): string {
	const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_");
	const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
	return join(agentDir, "peer-inbound", `${safe}-${hash}.json`);
}

/**
 * Remove ledger files whose records are all past the retention age.
 *
 * A ledger file survives as long as it holds records, so a session that ends
 * with an undelivered message would otherwise leave one file per session on
 * disk forever. Records older than maxAgeMs are terminal by the same rule
 * expireInflight()/reclaimDropped() apply, so dropping the whole file loses
 * nothing.
 *
 * Only files whose every record is terminal are removed. A file that still
 * holds an inflight record belongs to a session that may be running, and
 * its owner is the only one that can decide the record is really gone.
 */
export function sweepExpiredLedgers(
	agentDir: string,
	maxAgeMs = INBOUND_MAX_AGE_MS,
	at = Date.now(),
	exceptPath?: string,
): string[] {
	const dir = join(agentDir, "peer-inbound");
	const removed: string[] = [];
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return removed;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		if (exceptPath && path === exceptPath) continue;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LedgerFile>;
			if (!Array.isArray(raw.records)) continue;
			// A file is stale only when every record is terminal (dropped)
			// and the newest is older than the retention age. An inflight
			// record is kept however old: the owner's reconcile is the only
			// place that can turn it into a visible expired-undelivered
			// outcome, and a startup sweep must not silently delete the
			// only copy of an undelivered message before that happens. An
			// invalid row is not proof the file is stale either: keep it for
			// inspection rather than deleting the only recoverable copy of
			// a message it may describe.
			let newest = -Infinity;
			let valid = true;
			let hasInflight = false;
			for (const row of raw.records) {
				if (!isRecord(row)) {
					valid = false;
					break;
				}
				if (row.state === "inflight") hasInflight = true;
				const stamp = row.droppedAt ?? row.notedAt;
				if (stamp > newest) newest = stamp;
			}
			if (!valid || hasInflight || at - newest <= maxAgeMs) continue;
			rmSync(path, { force: true });
			removed.push(name);
		} catch {
			// A corrupt file is not worth guessing at; leave it for inspection.
		}
	}
	return removed;
}

export function createInboundLedger(opts: {
	path: string;
	sessionId: string;
	now?: () => number;
	/** Called when the ledger file cannot be written; the default is silent. */
	onPersistError?: (error: Error) => void;
}): InboundLedger {
	const now = opts.now ?? Date.now;
	const records: InboundRecord[] = [];
	// Set when the ledger file exists but could not be read; persists are
	// refused so the unreadable file is never overwritten.
	let unreadable: Error | null = null;

	// Known limit: two ledger instances for the same file (a /reload
	// landing while a previous instance's reconcile is still awaiting a
	// send) can interleave writes and briefly resurrect a removed record.
	// The window is milliseconds wide and self-heals: the next settle's
	// transcript scan confirms any record that was in fact delivered.
	function persist(): Error | undefined {
		// An unreadable file is never overwritten: it may hold the only
		// copy of undelivered messages. The load-time report already fired.
		if (unreadable) return unreadable;
		try {
			if (records.length === 0) {
				rmSync(opts.path, { force: true });
				return undefined;
			}
			mkdirSync(dirname(opts.path), { recursive: true });
			const file: LedgerFile = { version: 1, sessionId: opts.sessionId, records };
			// A unique temp name per write: two instances sharing the ledger
			// must not rename a half-written temp file into place.
			const tmp = `${opts.path}.${process.pid}.${randomUUID()}.tmp`;
			writeFileSync(tmp, JSON.stringify(file));
			renameSync(tmp, opts.path);
			return undefined;
		} catch (error) {
			// A failed write means the record is lost on reload while the
			// caller believes it was stored, so the failure is surfaced.
			const err = error instanceof Error ? error : new Error(String(error));
			opts.onPersistError?.(err);
			return err;
		}
	}

	function load() {
		let raw: string;
		try {
			raw = readFileSync(opts.path, "utf8");
		} catch (error) {
			// Only a missing file is an empty ledger. Any other read failure
			// (EACCES, EISDIR, ...) is surfaced and blocks later writes, so
			// an unreadable file is never silently overwritten.
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
			unreadable = error instanceof Error ? error : new Error(String(error));
			opts.onPersistError?.(unreadable);
			return;
		}
		let parsed: Partial<LedgerFile>;
		try {
			parsed = JSON.parse(raw) as Partial<LedgerFile>;
		} catch (error) {
			quarantine(raw, error instanceof Error ? error : new Error(String(error)));
			return;
		}
		if (parsed.sessionId !== opts.sessionId || parsed.version !== 1 || !Array.isArray(parsed.records)) {
			quarantine(raw, new Error("ledger file has an unexpected shape"));
			return;
		}
		for (const row of parsed.records) {
			if (!isRecord(row)) {
				// A skipped row would be erased by the next write, losing
				// the only record of an undelivered message. Treat the
				// file as corrupt instead: it is moved aside and reported.
				quarantine(raw, new Error("ledger file contains an invalid record"));
				records.length = 0;
				return;
			}
			records.push(row);
		}
	}

	/**
	 * A file that cannot be read must not be silently overwritten on the
	 * next write: it may hold the only copy of undelivered messages. It is
	 * moved aside so it can be inspected, and the loss is reported.
	 */
	function quarantine(raw: string, error: Error) {
		try {
			mkdirSync(dirname(opts.path), { recursive: true });
			// A unique name per quarantine: a second corrupt load must not
			// overwrite the forensic copy of the first.
			const backup = `${opts.path}.corrupt-${process.pid}-${randomUUID()}`;
			writeFileSync(backup, raw);
			// The original has to go: leaving it in place would make every
			// reload quarantine the same file again.
			rmSync(opts.path, { force: true });
		} catch (error) {
			// The backup failed too: the original stays at opts.path, so the
			// ledger must keep refusing writes or a later note() would
			// overwrite the unreadable file.
			unreadable = error instanceof Error ? error : new Error(String(error));
		}
		opts.onPersistError?.(new Error(`peer delivery ledger ${opts.path} is unreadable and was moved aside: ${error.message}`));
	}

	load();

	function find(messageId: string): InboundRecord | undefined {
		return records.find((r) => r.messageId === messageId);
	}

	/**
	 * Apply a change and write it out. If the write fails, the in-memory
	 * state is rolled back and the error is thrown: the caller must never
	 * believe a change is stored when it is not.
	 */
	function apply(change: () => void): void {
		const snapshot = records.map((r) => ({ ...r }));
		change();
		const err = persist();
		if (!err) return;
		records.length = 0;
		for (const row of snapshot) records.push(row);
		throw err;
	}

	return {
		note(record) {
			// The load-time validator requires details to carry the same
			// messageId; reject here so one malformed submission cannot
			// quarantine the whole file on the next reload.
			const details = record.details;
			if (
				typeof details !== "object" ||
				details === null ||
				(details as Record<string, unknown>).messageId !== record.messageId
			) {
				throw new Error(
					`inbound ledger record ${record.messageId} has details without a matching messageId`,
				);
			}
			const existing = find(record.messageId);
			if (existing) {
				// The retry or duplicate carries the sender's current payload:
				// a message id reused with corrected content must not
				// re-inject the stale one. The age clock and retry budget are
				// untouched for an inflight duplicate; a dropped record
				// reopens below with both restarted.
				const refresh = () => {
					existing.customType = record.customType;
					existing.content = record.content;
					existing.display = record.display;
					existing.details = record.details;
					existing.sentAt = record.sentAt;
				};
				if (existing.state !== "dropped") {
					// Already durable, but the duplicate may carry corrected
					// content: persist the refresh inside apply() so a failed
					// write rolls it back and the stored copy never diverges
					// from what a later re-injection would send.
					apply(refresh);
					return false;
				}
				// A sender retry reopens a dropped record. The change happens
				// inside apply() so a failed write rolls the reopen back too.
				const at = now();
				apply(() => {
					refresh();
					delete existing.dropReason;
					delete existing.droppedAt;
					// The age clock and the retry budget restart with the retry:
					// an old timestamp would let the next expire take it, and the
					// capped attempts of the previous round would drop it again
					// before a single send.
					existing.notedAt = at;
					existing.lastAttemptAt = at;
					existing.attempts = 0;
					existing.state = "inflight";
				});
				return false;
			}
			const at = now();
			apply(() => {
				records.push({
					...record,
					attempts: 0,
					lastAttemptAt: at,
					notedAt: at,
					state: "inflight",
				});
			});
			return true;
		},
		remove(messageId) {
			const index = records.findIndex((r) => r.messageId === messageId);
			if (index < 0) return;
			apply(() => {
				records.splice(index, 1);
			});
		},
		inflight() {
			return records.filter((r) => r.state === "inflight").sort((a, b) => a.notedAt - b.notedAt);
		},
		dropped() {
			return records.filter((r) => r.state === "dropped").sort((a, b) => a.notedAt - b.notedAt);
		},
		confirm(messageIds) {
			const removable = records.filter((r) => r.state === "inflight" && messageIds.has(r.messageId));
			if (removable.length === 0) return [];
			const removed: string[] = [];
			apply(() => {
				for (let i = records.length - 1; i >= 0; i--) {
					const r = records[i];
					if (r.state !== "inflight" || !messageIds.has(r.messageId)) continue;
					records.splice(i, 1);
					removed.push(r.messageId);
				}
			});
			return removed;
		},
		recordAttempt(messageId, at = now()) {
			const r = find(messageId);
			if (!r || r.state !== "inflight") return;
			apply(() => {
				r.attempts += 1;
				r.lastAttemptAt = at;
			});
		},
		markDropped(messageId, reason) {
			const r = find(messageId);
			if (!r || r.state !== "inflight") return;
			apply(() => {
				r.state = "dropped";
				r.dropReason = reason;
				r.droppedAt = now();
			});
		},
		expireInflight(maxAgeMs = INBOUND_MAX_AGE_MS, at = now(), exclude?: ReadonlySet<string>) {
			const expiring = records.filter(
				(r) =>
					r.state === "inflight" &&
					!exclude?.has(r.messageId) &&
					at - r.notedAt > maxAgeMs,
			);
			if (expiring.length === 0) return { expired: [] };
			const expired: string[] = [];
			apply(() => {
				for (const r of expiring) {
					// Never delete an undelivered message silently: it becomes
					// a visible terminal outcome the host can report.
					r.state = "dropped";
					r.dropReason = "expired";
					r.droppedAt = at;
					expired.push(r.messageId);
				}
			});
			return { expired };
		},
		reclaimDropped(maxAgeMs = INBOUND_MAX_AGE_MS, at = now()) {
			const stale = records.filter((r) => {
				if (r.state !== "dropped") return false;
				const droppedAt = r.droppedAt ?? r.notedAt;
				return at - droppedAt > maxAgeMs;
			});
			if (stale.length === 0) return 0;
			let removed = 0;
			apply(() => {
				for (let i = records.length - 1; i >= 0; i--) {
					const r = records[i];
					if (r.state !== "dropped") continue;
					const droppedAt = r.droppedAt ?? r.notedAt;
					if (at - droppedAt <= maxAgeMs) continue;
					records.splice(i, 1);
					removed += 1;
				}
			});
			return removed;
		},
	};
}
