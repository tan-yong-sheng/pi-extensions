// run-names.ts
//
// Names of the subagent runs a session has dispatched, kept durably so the
// control channel can recognise a run's stem even when the agent definition
// is gone: inline agents never appear in the agent registry, and a deleted
// or renamed definition drops out of it while its run is still addressable
// by name. The delivery blob carries the same name but is removed once the
// run is delivered, so a finished run needs this record to be refused with
// "has finished" instead of "unknown target" (Greptile review on #247).
//
// One file, scoped like the pending store (`runnames-<hash>.json` under the
// shared tmp root), so names from one Pi home or Pueue profile never leak
// into another. Writes are rare (once per dispatch) and small; read-modify-
// write races between two dispatches of the same session are tolerable — a
// lost name only degrades a refusal to "unknown target", never a delivery.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { GROUP, bgTasksTmpDir } from "../model/task-state.ts";

/** Names kept per session: far above any real fan-out, bounds the file. */
const MAX_NAMES_PER_SESSION = 256;
/** Sessions idle longer than this are pruned on write. */
const MAX_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type SessionNames = { names: string[]; at: number };
type RunNamesFile = Record<string, SessionNames>;

function runNamesPath(): string {
	return join(
		bgTasksTmpDir(),
		`runnames-${createHash("sha256")
			.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
			.digest("hex")
			.slice(0, 16)}.json`,
	);
}

function loadAll(path: string): RunNamesFile {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const out: RunNamesFile = {};
		for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof value !== "object" || value === null) continue;
			const { names, at } = value as { names?: unknown; at?: unknown };
			if (!Array.isArray(names) || typeof at !== "number") continue;
			const clean = names.filter((n): n is string => typeof n === "string" && n.trim() !== "");
			if (clean.length > 0) out[sessionId] = { names: clean, at };
		}
		return out;
	} catch {
		return {};
	}
}

function saveAll(path: string, data: RunNamesFile): void {
	const tmp = `${path}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
	renameSync(tmp, path);
}

function prune(data: RunNamesFile, now: number): RunNamesFile {
	const out: RunNamesFile = {};
	for (const [sessionId, entry] of Object.entries(data)) {
		if (now - entry.at <= MAX_SESSION_AGE_MS) out[sessionId] = entry;
	}
	return out;
}

/** Record the agent name of a dispatched run so the control channel can
 * resolve its stem later, even after the definition is gone. No-op for
 * shell tasks (no subagentAgent) and unknown sessions. */
export function recordRunName(sessionId: string | undefined, agentName: string | undefined, path: string = runNamesPath()): void {
	if (!sessionId || !agentName || agentName.trim() === "") return;
	const now = Date.now();
	const data = prune(loadAll(path), now);
	const entry = data[sessionId] ?? { names: [], at: now };
	// Re-recording moves the name to the front: newest dispatch first.
	entry.names = [agentName, ...entry.names.filter((n) => n !== agentName)].slice(0, MAX_NAMES_PER_SESSION);
	entry.at = now;
	data[sessionId] = entry;
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	saveAll(path, data);
}

/** Agent names this session has dispatched runs for, newest first. */
export function runNamesForSession(sessionId: string | undefined, path: string = runNamesPath()): string[] {
	if (!sessionId) return [];
	const entry = loadAll(path)[sessionId];
	return entry ? [...entry.names] : [];
}
