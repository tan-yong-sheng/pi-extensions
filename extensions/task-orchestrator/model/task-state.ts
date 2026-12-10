// task-state.ts
//
// Task state predicates, timing, and presentation for task-orchestrator (Step 3, C3
// split part 3 of 3). One deep module: what a pueue task *means* — state,
// result classification, age/duration formatting, scoping, and the model
// record shown to callers. Callers learn taskState + isActiveTask +
// normalizeTask + scopedTasks; exit-code grammars, stopped-result sets, and
// path canonicalization stay inside.
//
// Split from pueue-adapter.ts along the existing seam: nothing here spawns
// processes, touches groups, or reads labels beyond the session owner
// (taskSessionIdOf, needed by session scoping — the one upward edge, kept
// narrow and documented).

import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { positiveLimit } from "../../lib/output-limits.ts";
import { decode, LABEL_PREFIX } from "./task-label.ts";
import { firstLineSummary } from "../ui/overlay-layout.ts";

export const GROUP = process.env.BG_TASKS_GROUP?.trim() || "bg-tasks";
// Unified parallel slots per per-session group (plan: unified parallel 16,
// APPROVED 2026-09-25). Single group per session carries both shell and
// agent tasks; the old 4-slot default starved LLM burst mixes. Override
// with BG_TASKS_PARALLEL. Applies at group creation (`group add --parallel`);
// existing daemon groups keep their old slot count until recreated.
export const PARALLEL = positiveLimit(process.env.BG_TASKS_PARALLEL, 16);

const SESSION_GROUP_PREFIX = "pi-";

/** Shared tmp root: `<tmp>/pi-bg-tasks/` — one folder for every file this
 * extension owns (pending blobs, settled outbox, group lock, prompt dirs),
 * instead of scattering `pi-bg-tasks-*` / `pi-subagent-*` entries across
 * /tmp. Created on demand, owner-only (0700); concurrent creators race on
 * mkdirSync(EEXIST). Pre-created symlinks and foreign-owned directories
 * are rejected (fail closed) so blobs and prompt files never land in
 * attacker-controlled paths. */
export function bgTasksTmpDir(): string {
	const dir = join(tmpdir(), "pi-bg-tasks");
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch (error) {
		// Tolerate only the benign mkdir-vs-mkdir race (EEXIST): the
		// lstat/ownership checks below still run. Any other failure
		// (read-only tmp, permission) throws instead of returning an
		// unverified path for sensitive writes (OCR security).
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = (() => {
		try {
			return lstatSync(dir);
		} catch {
			// Raced deletion between mkdir and lstat: fail closed —
			// returning the unverified path would let another process
			// recreate/replace it before our write, bypassing the
			// symlink/ownership checks below (OCR security).
			throw new Error(`unable to verify bg-tasks temp directory: ${dir}`);
		}
	})();
	if (!stat.isDirectory()) throw new Error(`unsafe bg-tasks temp directory (not a directory): ${dir}`);
	const uid = process.getuid?.();
	if (typeof uid === "number" && stat.uid !== uid) {
		throw new Error(`unsafe bg-tasks temp directory (not owned by uid ${uid}): ${dir}`);
	}
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Non-fatal: ownership already verified; mode tighten is best-effort.
	}
	// Defense-in-depth (CR-E): verify the mode actually landed — a failed
	// chmod on a uid-owned dir is not exploitable by others (they cannot
	// write to it), so log-and-continue rather than throw. The dangerous
	// cases (symlink, foreign-owned dir) already threw above.
	try {
		const after = statSync(dir);
		if ((after.mode & 0o077) !== 0) {
			// Best-effort diagnostic; callers still fail on their own write
			// if the directory is genuinely unusable.
			try {
				const proc = (globalThis as { process?: { emitWarning?: (m: string) => void } }).process;
				proc?.emitWarning?.(`bg-tasks temp directory has loose permissions: ${dir}`);
			} catch { /* ignore warning plumbing failures */ }
		}
	} catch { /* lstat raced deletion; callers fail on write */ }
	return dir;
}

/**
 * The path of a file this extension owns, scoped to the daemon it talks to.
 *
 * Two daemons can run on one machine (different PUEUE_PROFILE, or a
 * different PUEUE_CONFIG_PATH), so a file name that does not name the
 * daemon would let one daemon's blob be read as another's. The scope hash
 * is the group name plus both daemon variables, and every owned file uses
 * it - one owner, so a new daemon variable cannot be added to one file
 * and missed by the others.
 *
 * `prefix` names the file: `pending`, `settled`, `vanished`, `runnames`.
 * The prefixes are distinct, so no two files can collide.
 */
export function scopedStatePath(prefix: string, suffix = "json"): string {
	const scope = createHash("sha256")
		.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
		.digest("hex")
		.slice(0, 16);
	return join(bgTasksTmpDir(), `${prefix}-${scope}.${suffix}`);
}

export type Scope = "session" | "directory" | "all";
export type PueueTask = Record<string, unknown> & { id: number; group?: string };
export type PueueState = {
	tasks?: Record<string, PueueTask>;
	groups?: Record<string, unknown>;
};
export type TaskState = { state: string; result?: string; exitCode?: number };

export function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** U6 (Phase 2c, R6): holder-block set. Returns the tasks currently
 * RUNNING in the given canonical directory — the dep-aware check lives
 * with the caller (after-gated successors of the holder pass). Queued /
 * stashed / paused tasks never block (grill Q7): the block fires on
 * actual concurrency, the proved hazard. Canonicalized both sides so a
 * symlinked cwd and a realpath'd daemon path still join.
 *
 * Accepts the DispatchListedTask structural subset (id/status/path) so
 * both dispatch paths + tests call it without casts — the runner input
 * type (task-dispatch.ts) is assignable to PueueTask as-is. */
/** Canonical daemon `status` shape for tests and fixtures:
 * `{ Running: {} }`, `{ Queued: {} }`, `{ Done: { result: ... } }`.
 * `taskState` reads the FIRST entry key lowercased — flat
 * `{ state: "running" }` objects do NOT decode (state becomes "state"). */
export function runningHoldersIn(tasks: PueueTask[], directory: string): PueueTask[] {
	let want: string;
	try {
		want = canonicalPath(directory);
	} catch {
		return [];
	}
	return tasks.filter((task) => {
		if (taskState(task).state !== "running") return false;
		if (typeof task.path !== "string") return false;
		try {
			return canonicalPath(task.path) === want;
		} catch {
			return false;
		}
	});
}

function numericExitCode(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (!value || typeof value !== "object") return undefined;
	const details = value as Record<string, unknown>;
	for (const key of ["return_code", "exit_code", "exitCode"]) {
		if (typeof details[key] === "number" && Number.isSafeInteger(details[key])) return details[key] as number;
	}
	return undefined;
}

export function taskState(task: PueueTask): TaskState {
	const value = task.status;
	if (!value || typeof value !== "object") return { state: String(value || "unknown") };
	const entries = Object.entries(value as Record<string, unknown>);
	const [rawState, payload] = entries[0] || ["unknown", undefined];
	const state = rawState.toLowerCase();
	if (rawState !== "Done" || !payload || typeof payload !== "object") return { state };
	const result = (payload as Record<string, unknown>).result;
	if (typeof result === "string") return { state, result: result.toLowerCase() };
	if (result && typeof result === "object") {
		const [name, details] = Object.entries(result as Record<string, unknown>)[0] || ["unknown", undefined];
		const exitCode = numericExitCode(details);
		return { state, result: name.toLowerCase(), ...(exitCode === undefined ? {} : { exitCode }) };
	}
	return { state };
}

export type TaskTiming = {
	createdAt?: string;
	startedAt?: string;
	finishedAt?: string;
	/** Delayed stash only: daemon `Stashed.enqueue_at`. Absent for a plain
	 * `--stashed` hold and for every other state. */
	scheduledAt?: string;
};

export function taskTiming(task: PueueTask): TaskTiming {
	const timing: TaskTiming = {
		...(typeof task.created_at === "string" ? { createdAt: task.created_at } : {}),
	};
	if (!task.status || typeof task.status !== "object") return timing;
	const statusKey = Object.keys(task.status as Record<string, unknown>)[0];
	const payload = Object.values(task.status as Record<string, unknown>)[0];
	if (!payload || typeof payload !== "object") return timing;
	const details = payload as Record<string, unknown>;
	if (typeof details.start === "string") timing.startedAt = details.start;
	if (typeof details.end === "string") timing.finishedAt = details.end;
	// pueue 4.0.4 spells the Stashed schedule `enqueue_at` (no 'd'); the
	// other states use `enqueued_at`, a dispatch time, not a start time.
	// Indefinite `--stashed` serializes it as null/absent. Gate on status
	// key so only Stashed tasks can have scheduledAt.
	if (statusKey === "Stashed" && typeof details.enqueue_at === "string") timing.scheduledAt = details.enqueue_at;
	return timing;
}

/** Activity-recency row for the overlay Details section (issue #11).
 *
 * Read-time derivation only: pure, daemon-free, no timers. The log-mtime
 * signal is injected (`logMtimeMs`) exactly like `loadLog` injects its
 * reader — pueue 4.0.4 exposes no per-task updated stamp in `status
 * --json` (task keys are command/created_at/.../status; Running carries
 * only enqueued_at+start), so the primary source is the task log file's
 * mtime. `formatStallAge`-style magnitudes with an "ago" suffix.
 *
 * Format reuses `formatDuration` (the Details duration grammar: "20s",
 * "2m 5s", "3h 12m") — no new time grammar, and its clamp keeps future
 * stamps at "0s ago", never negative.
 *
 * Last-active-only: running/paused → last active from log mtime
 * (undefined when the file is absent/unreadable → the caller omits the
 * row); anything else or any missing/unparsable stamp → undefined.
 * Terminal rows duplicated the Status line (state + duration already
 * shown); queue age already surfaces in list rows; only last-output
 * recency is a new signal. */
export type TaskActivity = { label: string; value: string };

/** Finite numbers can still fall outside the Date range (e.g. 8.64e15*2),
 * where `new Date(ms).toISOString()` throws RangeError. Validate the
 * constructed Date before formatting; invalid → undefined (row omitted). */
function isoOrUndefined(ms: number): string | undefined {
	if (!Number.isFinite(ms)) return undefined;
	const date = new Date(ms);
	if (!Number.isFinite(date.getTime())) return undefined;
	return date.toISOString();
}

export function taskActivity(task: PueueTask, nowMs: number = Date.now(), logMtimeMs?: number): TaskActivity | undefined {
	const status = taskState(task);
	const nowIso = isoOrUndefined(nowMs);
	if (nowIso === undefined) return undefined;
	if (status.state === "running" || status.state === "paused") {
		if (logMtimeMs === undefined) return undefined;
		const logIso = isoOrUndefined(logMtimeMs);
		if (logIso === undefined) return undefined;
		const value = formatDuration(logIso, nowIso);
		if (!value) return undefined;
		return { label: "Last active ", value: `${value} ago` };
	}
	return undefined;
}

export function formatAge(
	value: unknown,
	nowMs: number = Date.now(),
): string | undefined {
	if (typeof value !== "string") return undefined;
	const timestamp = Date.parse(value);
	if (!Number.isFinite(timestamp)) return undefined;
	const seconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

export function formatDuration(
	start: unknown,
	end?: string,
	nowMs: number = Date.now(),
): string | undefined {
	if (typeof start !== "string") return undefined;
	const startMs = Date.parse(start);
	const endMs = end === undefined ? nowMs : Date.parse(end);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return undefined;
	const seconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const remainingSeconds = seconds % 60;
	if (minutes < 60) return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remainingMinutes = minutes % 60;
	return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function isActiveState(state: string): boolean {
	return ["running", "paused", "queued", "stashed"].includes(state);
}

export function isActiveTask(task: PueueTask): boolean {
	return isActiveState(taskState(task).state);
}

const STOPPED_RESULTS = new Set(["killed", "removed", "cancelled", "canceled", "terminated"]);

// Passive stall thresholds (plan: passive stall, queued-only stateless).
// Unified 15m for both shell and subagent tasks — derived `age=now-startedAt`
// only when a new dispatch lands queued (running>=parallel). Env-tunable;
// `dev-server` long-runners should use onCompletion=silent to opt out
// (silent tasks are skipped by stallSummary, same rule as chain-graph).
export const STALL_COMMAND_MS = positiveLimit(process.env.BG_TASKS_STALL_COMMAND_MS, 15 * 60 * 1000);
export const STALL_AGENT_MS = positiveLimit(process.env.BG_TASKS_STALL_AGENT_MS, 15 * 60 * 1000);

export type StallEntry = { id: number; ageMs: number; command: string; isAgent: boolean };

export type StallSummary = {
	stalled: StallEntry[];
	running: number;
	queued: number;
};

/**
 * Passive stall summary (stateless): derive `age = now - startedAt` at
 * read time from taskTiming().startedAt. No timers, no PendingEntry
 * mutation, no batcher (keeps the pueue:119 reminder-spam lesson).
 *
 * Only running tasks past threshold are flagged as stalled (paused are
 * counted toward capacity but never reported as stalled — an intentional
 * pause that outlives the threshold is not a stall). Queued and terminal
 * tasks never stall — queuing is reported via the Tier 1 capacity line
 * at the `start` call site, not here.
 */
export function stallSummary(
	tasks: PueueTask[],
	nowMs: number = Date.now(),
	isSilent: (task: PueueTask) => boolean = () => false,
	isAgent: (task: PueueTask) => boolean = () => false,
): StallSummary {
	let running = 0;
	let queued = 0;
	const stalled: StallEntry[] = [];
	for (const task of tasks) {
		const state = taskState(task).state;
		if (state === "running" || state === "paused") running++;
		else if (state === "queued" || state === "stashed") queued++;
		else continue;
		if (state !== "running") continue;
		if (isSilent(task)) continue;
		const startedAt = taskTiming(task).startedAt;
		if (typeof startedAt !== "string") continue;
		const startedMs = Date.parse(startedAt);
		if (!Number.isFinite(startedMs)) continue;
		const ageMs = Math.max(0, nowMs - startedMs);
		const agent = isAgent(task);
		const threshold = agent ? STALL_AGENT_MS : STALL_COMMAND_MS;
		if (ageMs <= threshold) continue;
		stalled.push({
			id: task.id,
			ageMs,
			command: String(task.original_command ?? task.command ?? ""),
			isAgent: agent,
		});
	}
	stalled.sort((left, right) => right.ageMs - left.ageMs || left.id - right.id);
	return { stalled, running, queued };
}

export function formatStallAge(ageMs: number): string {
	const minutes = Math.max(0, Math.floor(ageMs / 60_000));
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		const rest = minutes % 60;
		return rest ? `${hours}h ${rest}m` : `${hours}h`;
	}
	return `${Math.floor(hours / 24)}d`;
}

export function isStoppedResult(result: string | undefined): boolean {
	return result !== undefined && STOPPED_RESULTS.has(result);
}

export function isFailedTask(task: PueueTask): boolean {
	const status = taskState(task);
	return status.state === "done" && status.result !== "success" && !isStoppedResult(status.result);
}

function taskOwner(task: PueueTask, sessionId?: string): "current-session" | "other-session" | "unowned" {
	const owner = decode(typeof task.label === "string" ? task.label : undefined).sessionId;
	if (!owner) return "unowned";
	return owner === sessionId ? "current-session" : "other-session";
}

/** Session owner of a task, via the label codec. Narrow upward edge used
 * by session scoping (here) and group migration (session-groups.ts). */
export function taskSessionIdOf(task: PueueTask): string | undefined {
	return decode(typeof task.label === "string" ? task.label : undefined).sessionId;
}

export function displayId(id: number): string {
	return `pueue:${id}`;
}

export function taskId(value: string | undefined): number | null {
	const raw = (value || "").trim().replace(/^pueue:/i, "");
	if (!/^\d+$/.test(raw)) return null;
	const id = Number(raw);
	return Number.isSafeInteger(id) ? id : null;
}

export function normalizeTask(task: PueueTask, sessionId?: string): Record<string, unknown> {
	const status = taskState(task);
	const age = formatAge(task.created_at);
	const owner = taskOwner(task, sessionId);
	const completion = decode(typeof task.label === "string" ? task.label : undefined).completion ?? "follow-up";
	const label = typeof task.label === "string" && !task.label.startsWith(LABEL_PREFIX) ? task.label : undefined;
	return {
		id: displayId(task.id), numericId: task.id, group: task.group,
		owner, onCompletion: completion,
		state: status.state, ...(status.result ? { result: status.result } : {}),
		...(status.exitCode === undefined ? {} : { exitCode: status.exitCode }),
		command: task.original_command ?? task.command ?? "", ...(label ? { label } : {}),
		path: task.path ?? undefined, createdAt: task.created_at ?? undefined, ...(age ? { age } : {}),
	};
}

/** One physical line per task for `bg_task action=list` — the row template
 * must never tear. The command contributes its first line only, cut with a
 * mark and dropped lines counted (Q7(b) via `firstLineSummary`); this was the
 * confirmed `.slice(0, 100)` defect that let an embedded newline start a
 * second, un-prefixed row. */
export function listRowLine(task: Record<string, unknown>): string {
	const age = task.age ? ` age=${task.age}` : "";
	const exit = task.exitCode === undefined ? "" : ` exit=${task.exitCode}`;
	const state = `${task.state}${task.result ? `/${task.result}` : ""}`;
	return `  ${task.id} [${state}]${age}${exit} :: ${firstLineSummary(String(task.command), 100)}`;
}

export function groupTasks(state: PueueState, groupName?: string): PueueTask[] {
	const group = groupName || GROUP;
	return Object.values(state.tasks || {}).filter((task) => task && task.group === group).sort((left, right) => left.id - right.id);
}

/** Groups holding any task in `state`. Used to decide whether `-g` may be emitted:
 * `-g` selects every task in the group, so it re-admits any task the wait has to
 * exclude — a stashed one (#29) or a paused one (#41) — regardless of the caller's
 * scope. */
function groupsHolding(state: PueueState, wanted: string): Set<string> {
	const groups = new Set<string>();
	for (const task of Object.values(state.tasks || {})) {
		if (!task || taskState(task).state !== wanted) continue;
		if (typeof task.group === "string") groups.add(task.group);
	}
	return groups;
}

/** Every group holding at least one `Stashed` task, across the whole
 * snapshot. `pueue wait -g <group>` selects every task in the group, so a
 * caller deciding whether the flag is safe needs the group's stashed
 * population — the stashed tasks inside one scope are not enough, because
 * the scope filter can hide one that the flag re-admits.
 *
 * Only tasks carrying a group are counted: an ungrouped task lives in the
 * default group, which no flag naming a managed group can select. */
export function stashedGroupsOf(state: PueueState): Set<string> {
	return groupsHolding(state, "stashed");
}

export function pausedGroupsOf(state: PueueState): Set<string> {
	return groupsHolding(state, "paused");
}

export function isManagedGroup(groupName: unknown): boolean {
	return typeof groupName === "string" && (groupName === GROUP || groupName.startsWith(`${SESSION_GROUP_PREFIX}${GROUP}-`));
}

function allGroupTasks(state: PueueState): PueueTask[] {
	return Object.values(state.tasks || {})
		.filter((task) => isManagedGroup(task.group))
		.sort((left, right) => left.id - right.id);
}

function currentDirectoryTasks(state: PueueState, groupName: string | undefined, directory: string): PueueTask[] {
	const tasks = groupName ? groupTasks(state, groupName) : allGroupTasks(state);
	const currentDirectory = canonicalPath(directory);
	return tasks.filter((task) => typeof task.path === "string" && canonicalPath(task.path) === currentDirectory);
}

export function scopedTasks(
	state: PueueState,
	scope: Scope,
	sessionId?: string,
	groupName?: string,
	directory = process.cwd(),
): PueueTask[] {
	if (scope === "all") return groupName ? groupTasks(state, groupName) : allGroupTasks(state);
	const tasks = scope === "directory"
		? currentDirectoryTasks(state, groupName, directory)
		: groupName
			? groupTasks(state, groupName)
			: allGroupTasks(state);
	return scope === "session" ? tasks.filter((task) => taskSessionIdOf(task) === sessionId) : tasks;
}
