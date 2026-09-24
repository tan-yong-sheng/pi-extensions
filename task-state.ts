// task-state.ts
//
// Task state predicates, timing, and presentation for bg-tasks (Step 3, C3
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

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { positiveLimit } from "../lib/prompt-cache.ts";
import { decode, LABEL_PREFIX } from "./task-label.ts";

export const GROUP = process.env.BG_TASKS_GROUP?.trim() || "bg-tasks";
export const PARALLEL = positiveLimit(process.env.BG_TASKS_PARALLEL, 4);

const SESSION_GROUP_PREFIX = "pi-";

export type Scope = "session" | "directory" | "all";
export type PueueTask = Record<string, unknown> & { id: number; group?: string };
export type PueueState = {
	tasks?: Record<string, PueueTask>;
	groups?: Record<string, unknown>;
};
export type TaskState = { state: string; result?: string; exitCode?: number };

function canonicalPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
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
};

export function taskTiming(task: PueueTask): TaskTiming {
	const timing: TaskTiming = {
		...(typeof task.created_at === "string" ? { createdAt: task.created_at } : {}),
	};
	if (!task.status || typeof task.status !== "object") return timing;
	const payload = Object.values(task.status as Record<string, unknown>)[0];
	if (!payload || typeof payload !== "object") return timing;
	const details = payload as Record<string, unknown>;
	if (typeof details.start === "string") timing.startedAt = details.start;
	if (typeof details.end === "string") timing.finishedAt = details.end;
	return timing;
}

export function formatAge(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const timestamp = Date.parse(value);
	if (!Number.isFinite(timestamp)) return undefined;
	const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

export function formatDuration(start: unknown, end: unknown = new Date().toISOString()): string | undefined {
	if (typeof start !== "string" || typeof end !== "string") return undefined;
	const startMs = Date.parse(start);
	const endMs = Date.parse(end);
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

export function groupTasks(state: PueueState, groupName?: string): PueueTask[] {
	const group = groupName || GROUP;
	return Object.values(state.tasks || {}).filter((task) => task && task.group === group).sort((left, right) => left.id - right.id);
}

function isManagedGroup(groupName: unknown): boolean {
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
