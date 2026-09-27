// bg-tasks/index.ts
//
// Minimal durable background tasks for Pi. Pueue owns the daemon, queue,
// process lifecycle, state, and logs; this extension adapts its CLI to one
// LLM-callable tool and one optional human task inspector.
//
// Environment:
//   BG_TASKS_PUEUE_BIN        override the pueue executable
//   BG_TASKS_PUEUED_BIN       override the pueued executable
//   BG_TASKS_GROUP            base Pueue group name (default: bg-tasks);
//                             per-session groups use a hash of the full session ID
//   BG_TASKS_PARALLEL         parallel slots per group when first created (default: 16)
//   BG_TASKS_STALL_COMMAND_MS shell-task stall threshold in ms (default: 900000 = 15m)
//   BG_TASKS_STALL_AGENT_MS   subagent-task stall threshold in ms (default: 900000 = 15m)
//   BG_TASKS_MIGRATE_PARALLEL auto-migrate legacy 4-slot groups to 16 (default: enabled; set "false" to preserve manual tuning)
//   BG_TASKS_MAX_OUTPUT_CHARS model-visible output cap (default: 100000)
//   BG_TASKS_LOG_LINES        log lines returned by status (default: 15)
//   BG_TASKS_POLL_MS          footer and inspector polling interval (default: 3000)
//
// Per-session groups: each Pi session gets its own pueue group so that parallel
// coding agents do not compete for the same concurrency pool.  Groups use a
// collision-resistant hash of the full session ID.  Legacy groups are adopted
// when they still contain tasks for the current session.  Groups are not removed
// speculatively at startup because process-local tracking cannot safely identify
// a live agent in another Pi process. On session shutdown owned tasks are
// stopped, while empty group records remain for explicit cleanup so another
// session cannot enqueue work between the emptiness check and group removal.
//
// Lifecycle: tasks are stopped on deliberate session replacement/exit, but
// survive /reload. Unexpected Pi crashes may leave tasks running in Pueue;
// session_start reconciles and warns about them. Terminal transitions send a
// compact LLM notification; logs are fetched only when the agent requests them.
// Execution policy: exact-match commands have one owner; foreground execution
// wins, and an active matching background task is stopped before foreground runs.

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as Subagent from "./subagent.ts";
import { isDangerousCommand } from "./danger-patterns";
import { TaskInspector } from "./background-task-inspector.ts";
import { ExecutionPolicy, duplicateBackgroundReason, normalizeExecutionCommand } from "./execution-policy.ts";
import {
	allStatusSnapshot,
	cliError,
	modelText,
	parseJson,
	runPueue,
	statusSnapshot,
	ensureReady,
	getPueueBin,
	getPueuedBin,
	LOG_LINES,
	POLL_MS,
} from "./pueue-process.ts";
import {
	STALL_AGENT_MS,
	STALL_COMMAND_MS,
	formatStallAge,
	GROUP,
	displayId,
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	normalizeTask,
	scopedTasks,
	stallSummary,
	taskId,
	taskSessionIdOf,
	taskState,
	type PueueTask,
	type Scope,
} from "./task-state.ts";
import {
	sessionLabel,
	taskMetadata,
	parseAfterIds,
	parseChainParam,
	mintChainId,
	parseCompletionMode,
	parsePriority,
	priorityArgs,
	parseDelay,
	delayArgs,
	type CompletionMode,
} from "./task-label.ts";
import {
	cleanupInactiveGroups,
	sessionTasks,
	stopSessionTasks,
	stopTask,
} from "./task-ops.ts";
import {
	ensureGroupAndRun,
	sessionGroups,
	resolveSessionGroups,
	withGroupMutationLock,
	forgetSessionGroup,
} from "./session-groups.ts";

const LIGHT_BLUE_BG = "\x1b[48;2;183;223;255m";
const LIGHT_BLUE_FG = "\x1b[38;2;11;70;110m";
const ANSI_RESET = "\x1b[0m";

type Action = "start" | "status" | "kill" | "list" | "cleanup" | "restart";
type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	details: unknown;
	isError?: boolean;
};
type FooterContext = {
	ui: {
		setStatus: (key: string, value: string | undefined) => void;
		notify: (message: string, level: "info" | "warning" | "error") => void;
	};
	sessionManager: { getSessionId: () => string; getCwd: () => string };
	isIdle: () => boolean;
};
type CompletionNotifier = (task: PueueTask, sessionId: string) => void;

let footerTimer: ReturnType<typeof setInterval> | null = null;
let footerContext: FooterContext | null = null;
let footerSessionId: string | null = null;
let footerPollInFlight = false;
// A refresh requested while a poll is in flight is never dropped: the
// in-flight poll sets this flag and runs one more pass in `finally`.
// (Dropping it was the f8 hole — dispatch's refresh vanished while a stale
// poll held the lock, the timer died on stale-empty data, and the tail's
// queued→done edge was never observed.)
let footerRefreshQueued = false;
// Consecutive polls with zero active tasks. The timer only goes idle after
// EMPTY_POLLS_BEFORE_IDLE confirmations, so a task queued between a snapshot
// and the timer-clear still gets observed.
let footerEmptyPolls = 0;
const EMPTY_POLLS_BEFORE_IDLE = 2;
// Timestamp of the last queue (bg_task start / subagent dispatch). A quiesce
// snapshot younger than this is suspect — keep polling instead of idling.
let lastDispatchAt = 0;
/** Stamp a dispatch; called on every bg_task start / subagent queue. */
function noteTaskDispatched(): void {
	lastDispatchAt = Date.now();
}
function footerDebug(...args: unknown[]): void {
	if (process.env.BG_TASKS_DEBUG) console.error("[bg-tasks]", ...args);
}
// Settle pass: after the last active task goes terminal, run one extra
// refresh so fast tasks (queued→done inside one POLL_MS window) still fire
// their completion notification instead of dying with the timer.
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let completionNotifier: CompletionNotifier | null = null;
let shuttingDown = false;
// Extension host for out-of-notifier sends (vanish
// note). Set alongside completionNotifier; cleared on shutdown so stray
// waiters can't send after teardown.
let extensionPi: ExtensionAPI | null = null;
function piSend(content: string, options: { triggerTurn: boolean; details: unknown }): void {
	if (!extensionPi) throw new Error("extension host unavailable");
	extensionPi.sendMessage(
		{ customType: "bg-tasks-notification", content, display: true, details: options.details },
		{ deliverAs: "followUp", triggerTurn: options.triggerTurn },
	);
}
import {
	Delivery,
	filePendingStore,
	type ObserveResult,
} from "./delivery.ts";
import {
	buildGraph,
	collectAncestors,
	collectDescendants,
	graphMaxLines,
	graphMaxTasks,
} from "./chain-graph.ts";
import { boundedText } from "../lib/prompt-cache.ts";
import { flushFollowUpBatch } from "./follow-up-flush.ts";
import { extractSubagentFinalOutput, formatSubagentResultBlock } from "./subagent-output.ts";
import { ReceiptLedger, type DeliveryKind, type HostGateway } from "./delivery-sender.ts";

function emptyObserveResult(): ObserveResult {
	return { followUp: [], immediate: [], silent: [], parked: [], vanish: [], spawnWaiters: [] };
}

// Delivery owns all terminal-state delivery state: observation registries,
// the settled follow-up queue, the pending file store, hold claims, and
// vanish detection (Step 1, C2). index.ts keeps the host wiring — footer,
// sends, waiter loops, snapshots — and performs the effects Delivery
// returns. One Delivery per process; sessions multiplex by sessionId keys.
const delivery = new Delivery({ store: filePendingStore() });
function deliveryWaitRunner(numericId: number): Promise<boolean> {
	return runPueue(["wait", "-q", String(numericId)], undefined, 0)
		.then((waited) => waited.code === 0)
		.catch(() => false);
}
function deliveryLogReader(numericId: number): Promise<string | undefined> {
	return captureTaskOutput(numericId);
}
function deliveryHost(): Delivery {
	// Tests construct their own Delivery with a memory store + scripted
	// waiter; the process singleton binds the real adapters once here.
	delivery.bindHostAdapters(deliveryWaitRunner, deliveryLogReader, scheduleFollowUpFlush);
	return delivery;
}
const executionPolicy = new ExecutionPolicy();
const executionInputs = new Map<string, unknown>();

function lightBlue(value: string): string {
	return `${LIGHT_BLUE_BG}${LIGHT_BLUE_FG}${value}${ANSI_RESET}`;
}

function capacityText(tasks: PueueTask[], groupName: string, groups: unknown): string {
	const running = tasks.filter((task) => task.group === groupName && (taskState(task).state === "running" || taskState(task).state === "paused")).length;
	const queued = tasks.filter((task) => task.group === groupName && (taskState(task).state === "queued" || taskState(task).state === "stashed")).length;
	let slots: number | undefined;
	if (groups && typeof groups === "object") {
		const entry = (groups as Record<string, unknown>)[groupName];
		if (entry && typeof entry === "object") {
			const parallel = (entry as Record<string, unknown>).parallel_tasks;
			if (typeof parallel === "number" && Number.isSafeInteger(parallel) && parallel > 0) slots = parallel;
		}
	}
	const slotText = slots === undefined ? "?" : String(slots);
	return `\ncapacity: ${running}/${slotText} running, ${queued} queued (group ${groupName}, see bg_task list)`;
}

function activeCounts(tasks: PueueTask[]): { running: number; queued: number; failed: number } {
	let running = 0;
	let queued = 0;
	let failed = 0;
	for (const task of tasks) {
		const status = taskState(task);
		if (status.state === "running" || status.state === "paused") running++;
		if (status.state === "queued" || status.state === "stashed") queued++;
		if (isFailedTask(task)) failed++;
	}
	return { running, queued, failed };
}

function footerText(tasks: PueueTask[]): string | undefined {
	const agentTasks = tasks.filter((t) => !!taskMetadata(t).subagentAgent);
	const shellTasks = tasks.filter((t) => !taskMetadata(t).subagentAgent);
	const agentCounts = activeCounts(agentTasks);
	const shellCounts = activeCounts(shellTasks);
	const hasAgent = agentCounts.running + agentCounts.queued + agentCounts.failed > 0;
	const hasShell = shellCounts.running + shellCounts.queued + shellCounts.failed > 0;
	if (!hasAgent && !hasShell) return undefined;
	const shellParts: string[] = [];
	if (shellCounts.running) shellParts.push(`${shellCounts.running} running`);
	if (shellCounts.queued) shellParts.push(`${shellCounts.queued} queued`);
	if (shellCounts.failed) shellParts.push(`${shellCounts.failed} failed`);
	const agentParts: string[] = [];
	if (agentCounts.running) agentParts.push(`${agentCounts.running} running`);
	if (agentCounts.queued) agentParts.push(`${agentCounts.queued} queued`);
	if (agentCounts.failed) agentParts.push(`${agentCounts.failed} failed`);
	if (hasAgent && hasShell) {
		return lightBlue(` bg ${shellParts.join(" · ")} · agents ${agentParts.join(" · ")} `);
	}
	if (hasAgent) {
		return lightBlue(` agents ${agentParts.join(" · ")} `);
	}
	return lightBlue(` bg ${shellParts.join(" · ")} `);
}

let lastFooterText: string | undefined;

function escapeXml(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

function toolInputRecord(input: unknown): Record<string, unknown> | undefined {
	return input && typeof input === "object" ? input as Record<string, unknown> : undefined;
}

function executionCommand(toolName: string, input: unknown): string | undefined {
	if (toolName !== "bash" && toolName !== "powershell" && toolName !== "bg_task") return undefined;
	const record = toolInputRecord(input);
	if (toolName === "bg_task" && record?.action !== "start") return undefined;
	return normalizeExecutionCommand(record?.command);
}

function foregroundCommandsInCurrentAssistant(ctx: { sessionManager: { getLeafEntry: () => unknown } }): Set<string> {
	const entry = ctx.sessionManager.getLeafEntry();
	const entryRecord = toolInputRecord(entry);
	const message = toolInputRecord(entryRecord?.message);
	if (entryRecord?.type !== "message" || message?.role !== "assistant" || !Array.isArray(message.content)) return new Set();
	const commands = new Set<string>();
	for (const content of message.content) {
		const item = toolInputRecord(content);
		if (item?.type !== "toolCall" || (item.name !== "bash" && item.name !== "powershell")) continue;
		const command = executionCommand(String(item.name), item.arguments);
		if (command) commands.add(command);
	}
	return commands;
}

function syncBackgroundPolicy(tasks: PueueTask[]): void {
	executionPolicy.syncBackground(tasks.filter(isActiveTask).map((task) => ({
		id: task.id,
		command: String(task.original_command ?? task.command ?? ""),
	})));
}

function backgroundTaskId(result: unknown): number | undefined {
	const resultRecord = toolInputRecord(result);
	const details = toolInputRecord(resultRecord?.details);
	const task = toolInputRecord(details?.task);
	return typeof task?.numericId === "number" && Number.isSafeInteger(task.numericId) ? task.numericId : undefined;
}

async function stopConflictingBackground(
	conflict: { taskId?: number },
	sessionId: string,
	groupNames: readonly string[],
	signal: AbortSignal | undefined,
): Promise<boolean> {
	if (conflict.taskId === undefined) return true;
	try {
		return await withGroupMutationLock(async () => {
			const tasks = await sessionTasks(sessionId, groupNames, signal);
			syncBackgroundPolicy(tasks);
			const task = tasks.find((candidate) => candidate.id === conflict.taskId);
			if (!task || !isActiveTask(task)) return true;
			const stateName = taskState(task).state;
			const result = await stopTask(task.id, stateName, signal, task.group || groupNames[0]);
			if (result.code !== 0) return false;
			const remaining = await sessionTasks(sessionId, groupNames, signal);
			syncBackgroundPolicy(remaining);
			return !remaining.some((candidate) => candidate.id === task.id && isActiveTask(candidate));
		}, signal);
	} catch {
		return false;
	}
}

// Thin host shims over Delivery; the module owns the state, the host owns
// the side effects (daemon CLI, extension sends, footer). Idempotent: the
// delivery truth lives in Delivery, so repeated observations are no-ops
// once the host confirms them.
// Latest daemon snapshot per session, refreshed on every poll/waiter pass.
// Lets the completion-notifier path hand the ChainGraph walk live labels
// without a fresh daemon read (the notifier only receives one task).
const lastPollSnapshot = new Map<string, PueueTask[]>();
function rememberSnapshot(sessionId: string, tasks: PueueTask[]): void {
	lastPollSnapshot.set(sessionId, tasks);
}
function followUpLiveSnapshot(sessionId: string, _numericId: number): PueueTask[] {
	return lastPollSnapshot.get(sessionId) ?? [];
}
async function catchUpTransitions(sessionId: string | undefined): Promise<void> {
	if (!sessionId || shuttingDown) return;
	try {
		const groupNames = sessionGroups(sessionId);
		const tasks = await sessionTasks(sessionId, groupNames);
		if (shuttingDown) return;
		performEffects(deliveryHost().observe(tasks, sessionId, "catchup", true));
		await refreshFooter();
	} catch {
		// Poll loop will pick it up; best-effort only.
	}
}

/** @deprecated Use performEffects(delivery.observe(...)). Kept for the transition only. */
function observeTaskTransitions(tasks: PueueTask[], sessionId: string, notify: boolean): void {
	performEffects(deliveryHost().observe(tasks, sessionId, "poll", notify));
}

function applyFooter(tasks: PueueTask[]): void {
	syncBackgroundPolicy(tasks);
	if (!footerContext) return;
	const nextFooter = footerText(tasks);
	if (nextFooter === lastFooterText) {
		// Counts unchanged — skip noisy setStatus that Appends to scrollback as repeated `bg 1 running` lines every 3s (see pi-bg-task-overlay-f1.jpg #57 4m44s→5m17s loop for long `gh pr checks` poll).
		// Still keep timer for completionNotifier active→done wake, but don't re-render footer.
	} else {
		lastFooterText = nextFooter;
		footerContext.ui.setStatus("bg-tasks", nextFooter);
	}
	if (tasks.some(isActiveTask)) {
		footerEmptyPolls = 0;
		if (!footerTimer) footerTimer = setInterval(() => void refreshFooter(), POLL_MS);
		return;
	}
	// No active tasks in this snapshot — but don't trust a single quiesce.
	// A task queued after the snapshot was taken (or a dispatch whose own
	// refresh was queued behind an in-flight poll) would otherwise strand
	// both the footer text and its completion notification (f8: ghost
	// `bg 1 running` + missing tail follow-up).
	footerEmptyPolls += 1;
	const recentDispatch = Date.now() - lastDispatchAt < POLL_MS * 2;
	if (footerEmptyPolls < EMPTY_POLLS_BEFORE_IDLE || recentDispatch) {
		if (!footerTimer) footerTimer = setInterval(() => void refreshFooter(), POLL_MS);
		footerDebug(`quiesce? emptyPolls=${footerEmptyPolls} recentDispatch=${recentDispatch} — holding timer`);
		return;
	}
	footerEmptyPolls = 0;
	if (!footerTimer) return;
	{
		clearInterval(footerTimer);
		footerTimer = null;
		// One settle pass after quiesce: catches transitions that landed
		// between the last two polls (fast echo-style tasks, gated chain
		// tails) so their follow-up notification is not lost.
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = setTimeout(() => {
			settleTimer = null;
			void refreshFooter();
		}, POLL_MS);
	}
}

export { catchUpTransitions, noteTaskDispatched, spawnCompletionWaiter };

// Footer refresh fan-in: subagent dispatch requests a refresh after queueing
// (was delivery-shim's callback registry; now a direct call since only one
// host exists in-process). Never throws — dispatch must not fail on UI.
/** Request one footer refresh (best-effort; poll loop covers failures). */
export function requestFooterRefresh(): void {
	try {
		void refreshFooter();
	} catch {
		// Host wiring is best-effort; the poll loop still covers refreshes.
	}
}

// Back-compat shims: subagent.ts dynamic-imports these names (Step 1 keeps
// the seam, moves the state). Prefer the Delivery interface for new code.
/** @deprecated Use delivery.markQueued via deliveryHost(). */
export function markTaskQueued(sessionId: string, numericId: number, state = "queued"): void {
	deliveryHost().markQueued(sessionId, numericId, state);
}

/** Dispatch-time blob write, shared by bg_task and subagent dispatch paths. */
export function noteDispatch(
	sessionId: string | undefined,
	numericId: number,
	entry: { group?: string; onCompletion?: CompletionMode; command?: string; queuedAt: number; chainAfter?: number[]; completionInstruction?: string },
): void {
	deliveryHost().noteDispatch(sessionId, numericId, entry);
}

// Id-reuse guard helper: stamp daemon created_at onto the blob post-add
// (async, best-effort). A later created_at mismatch means `pueue reset`
// recycled the id — the blob is treated as vanished, never as ours.
export async function stampDaemonCreatedAt(groupName: string, numericId: number): Promise<void> {
	try {
		const state = await statusSnapshot(undefined, groupName);
		const task = Object.values(state.tasks || {}).find((item) => item.id === numericId);
		const createdAt = task && typeof task.created_at === "string" ? task.created_at : undefined;
		if (createdAt) deliveryHost().updateBlob(numericId, { daemonCreatedAt: createdAt });
	} catch {
		// Best-effort only: blobs without the field skip the guard.
	}
}

// Seen-tracking for finished tasks, retained for the `c` clean flow (footer
// `done` badge bookkeeping lives here, next to the footer it serves).
const seenFinishedTasks = new Set<string>();
function finishedKey(sessionId: string, numericId: number): string {
	return `${sessionId}:${numericId}`;
}
function isSeenFinished(task: PueueTask): boolean {
	const sessionId = footerSessionId;
	return !!sessionId && seenFinishedTasks.has(finishedKey(sessionId, task.id));
}
function markFinishedSeen(sessionId: string | undefined, numericId: number): void {
	if (sessionId) seenFinishedTasks.add(finishedKey(sessionId, numericId));
}

// U5-removed: hold claims are gone. Kept as a no-op export so subagent.ts
// (updated in the same change) and any external import do not break.
export function claimHoldPredecessors(_sessionId: string | undefined, _depIds: number[]): void {
	return;
}

// Event-equivalent waiter (our child.on('close')): `pueue wait -q <id>` is
// blocking and daemon-side, so a task that goes terminal between polls can't
// slip through. Fire-and-forget per dispatch; the existing poll stays as
// fallback (waiter failure degrades to today's behavior, never worse).
// Effect loop lives here (needs daemon snapshots + footer); the delivery
// truth lives in Delivery — the waiter only reports, never decides.
function spawnCompletionWaiter(sessionId: string | undefined, numericId: number): void {
	if (!sessionId || shuttingDown) return;
	const host = deliveryHost();
	void (async () => {
		try {
			const settled = await host.waitForId(numericId);
			if (shuttingDown || footerSessionId !== sessionId) return;
			if (!settled) return; // poll fallback covers it
			const groupNames = sessionGroups(sessionId);
			const tasks = await sessionTasks(sessionId, groupNames);
			if (shuttingDown || footerSessionId !== sessionId) return;
			const task = tasks.find((t) => t.id === numericId);
			if (!task || isActiveTask(task)) return; // still active: poll owns it
			performEffects(host.observe([task], sessionId, "waiter", true));
			rememberSnapshot(sessionId, tasks);
			await refreshFooter();
		} catch {
			// Poll fallback covers waiter failures (daemon down, etc.).
		}
	})();
}

// Effect performer: Delivery classifies (pure, returns effects), the host
// performs. Single terminal-delivery path shared by waiter + poll +
// catch-up + reconcile. Delivery truth: confirmed only on successful send —
// a send failure stays un-confirmed so the next pass retries instead of
// stranding the task as observed-done.
function performEffects(result: ObserveResult): void {
	if (shuttingDown) return;
	const host = deliveryHost();
	for (const { sessionId, numericId } of result.spawnWaiters) {
		if (!shuttingDown) spawnCompletionWaiter(sessionId, numericId);
	}
	for (const { task, sessionId, live } of result.followUp) {
		host.enqueueFollowUp(task, sessionId, live);
	}
	for (const { task, sessionId } of result.silent) {
		host.confirmSilent(sessionId, task.id);
	}
	for (const { task, sessionId } of result.parked) {
		footerDebug(`parked pueue:${task.id}`);
	}
	for (const { task, sessionId, silenced } of result.immediate) {
		deliverImmediate(task, sessionId, silenced);
	}
	for (const pending of result.vanish) {
		sendVanishNote(pending);
	}
}

function deliverImmediate(task: PueueTask, sessionId: string, silenced: boolean): void {
	if (shuttingDown || deliveryHost().isDelivered(sessionId, task.id)) return;
	footerDebug(`delivering pueue:${task.id}`);
	// Row-7 through-path: receipt per immediate note (queued → sent →
	// confirmed/dropped) so immediate + vanish share the settled trace.
	const receipt = receiptLedger.enqueue("immediate", sessionId, task.id);
	try {
		completionNotifier?.(task, sessionId);
		// Follow-up notifications queue for the fast host flush (which owns
		// the delivered mark); everything else confirms synchronously here.
		const meta = taskMetadata(task);
		if (meta.onCompletion !== "follow-up" || deliveryHost().isSilent(sessionId, task.id)) {
			deliveryHost().confirmImmediate(sessionId, task.id);
		}
		receiptLedger.mark(receipt.id, "sent");
		receiptLedger.mark(receipt.id, "confirmed");
	} catch (error) {
		receiptLedger.mark(receipt.id, "dropped", error instanceof Error ? error.message : String(error));
		footerDebug(`notify failed pueue:${task.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
/** @deprecated Use performEffects(delivery.observe(...)). Kept for the transition only. */
function deliverTerminal(task: PueueTask, sessionId: string, meta: { onCompletion: CompletionMode; subagentAgent?: string }, _source: string): void {
	const host = deliveryHost();
	if (shuttingDown || host.isDelivered(sessionId, task.id)) return;
	footerDebug(`delivering pueue:${task.id}`);
	try {
		completionNotifier?.(task, sessionId);
		if (meta.onCompletion !== "follow-up" || host.isSilent(sessionId, task.id)) {
			host.confirmImmediate(sessionId, task.id);
		}
	} catch (error) {
		footerDebug(`notify failed pueue:${task.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
/** @deprecated Use performEffects(delivery.observe(...)). Kept for the transition only. */
function notifyTerminal(task: PueueTask, sessionId: string, source: string): void {
	performEffects(deliveryHost().observe([task], sessionId, source === "waiter" ? "waiter" : "poll", true));
}

async function refreshFooter(): Promise<void> {
	if (!footerContext) return;
	if (footerPollInFlight) {
		// Never drop: run one more pass when the in-flight poll finishes.
		footerRefreshQueued = true;
		return;
	}
	const sessionId = footerSessionId;
	if (!sessionId) return;
	const groupNames = sessionGroups(sessionId);
	footerPollInFlight = true;
	try {
		const tasks = await sessionTasks(sessionId, groupNames);
		if (shuttingDown || footerSessionId !== sessionId) return;
		performEffects(deliveryHost().observe(tasks, sessionId, "poll", true));
		rememberSnapshot(sessionId, tasks);
		performEffects(checkVanishEffects(tasks, sessionId));
		applyFooter(tasks);
		footerDebug(`poll tasks=${tasks.length} active=[${tasks.filter(isActiveTask).map((t) => t.id).join(",")}] timer=${footerTimer ? "alive" : "idle"}`);
	} catch {
		// Tool calls report actionable errors. The footer stays quiet when the
		// optional daemon is unavailable or has not been started yet.
	} finally {
		footerPollInFlight = false;
		if (footerRefreshQueued && !shuttingDown && footerContext) {
			footerRefreshQueued = false;
			void refreshFooter();
		}
	}
}

// Vanish-loud adapter: Delivery decides which blobs are absent (pure);
// the host sends the one note per blob. Silence made 97/98 undebuggable:
// a dispatched-but-undelivered task absent from the daemon snapshot
// (cleaned/removed/reset) gets ONE note, then the blob is forgotten.
function checkVanishEffects(tasks: PueueTask[], sessionId: string): ObserveResult {
	const result = emptyObserveResult();
	result.vanish.push(...deliveryHost().checkVanish(tasks, sessionId));
	return result;
}

/** Coalesced note for a superseded receipt (plan row 7): the old run's
 * queued note (e.g. a kill note dropped by restart) is delivered ONCE as
 * context on the new run instead of vanishing silently. File-backed truth
 * is untouched (resetForRestart already moved it); this is trace only.
 * Best-effort: a send throw leaves the receipt superseded (no retry — the
 * new run's own notify carries the outcome). */
// Notify-path sender (Lavish §2b): no-turn notes go through the gateway
// so wake intent lives behind one seam. Falls back to piSend only when
// the gateway is unbound (pre-session_start edge).
function sendNotifyNote(content: string, details: unknown): void {
	if (hostGateway) hostGateway.sendNotify(content, details);
	else piSend(content, { triggerTurn: wakeFor("immediate").triggerTurn, details });
}
function sendSupersededNote(sessionId: string, numericId: number, reason: string, commandPreview: string): void {
	if (shuttingDown || (!extensionPi && !hostGateway)) return;
	const receipt = receiptLedger.enqueue("immediate", sessionId, numericId);
	try {
		sendNotifyNote(`<background-task-notification>\n  <task-id>${escapeXml(displayId(numericId))}</task-id>\n  <status>superseded</status>\n  <command>${escapeXml(commandPreview.slice(0, 80))}</command>\n  <note>${escapeXml(`Earlier completion for this task was ${reason} before delivery (stopped, then restarted). The new run's notification carries the outcome. Do not auto-restart unless asked.`)}</note>\n</background-task-notification>`, { task: { id: displayId(numericId), command: commandPreview.slice(0, 80) } });
		receiptLedger.mark(receipt.id, "sent");
		receiptLedger.mark(receipt.id, "confirmed");
	} catch (error) {
		receiptLedger.mark(receipt.id, "dropped", error instanceof Error ? error.message : String(error));
		footerDebug(`superseded note failed pueue:${numericId}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function sendVanishNote(pending: { id: number; command?: string; onCompletion?: CompletionMode; sessionId?: string }): void {
	if (shuttingDown || (!extensionPi && !hostGateway)) return;
	const sessionId = pending.sessionId;
	if (!sessionId) return;
	const host = deliveryHost();
	if (host.isDelivered(sessionId, pending.id)) {
		host.removeBlob(pending.id);
		return;
	}
	const preview = (pending.command || "").slice(0, 80);
	const mode = pending.onCompletion ?? "follow-up";
	footerDebug(`vanish noting pueue:${pending.id}`);
	// Row-7 through-path: vanish shares the receipt trace (kind vanish).
	const receipt = receiptLedger.enqueue("vanish", sessionId, pending.id);
	try {
		sendNotifyNote(`<background-task-notification>\n  <task-id>${escapeXml(displayId(pending.id))}</task-id>\n  <status>vanished</status>\n  <command>${escapeXml(preview)}</command>\n  <note>${escapeXml(`Task vanished from the pueue daemon before delivery (cleaned, removed, or group reset; wake mode was ${mode}). No result exists to report. Re-run it if the result matters. Do not auto-restart unless asked.`)}</note>\n</background-task-notification>`, { task: { id: displayId(pending.id), command: preview } });
		host.confirmVanish(sessionId, pending.id);
		receiptLedger.mark(receipt.id, "sent");
		receiptLedger.mark(receipt.id, "confirmed");
	} catch (error) {
		receiptLedger.mark(receipt.id, "dropped", error instanceof Error ? error.message : String(error));
		footerDebug(`vanish note failed pueue:${pending.id}: ${error instanceof Error ? error.message : String(error)}`);
	}
}
/** @deprecated Use performEffects(checkVanishEffects(...)). Kept for the transition only. */
function noteVanishedPending(tasks: PueueTask[], sessionId: string): void {
	performEffects(checkVanishEffects(tasks, sessionId));
}
async function reconcileSession(ctx: FooterContext, sessionId: string, notifyActive: boolean): Promise<void> {
	try {
		const groupNames = await resolveSessionGroups(sessionId, undefined, { startDaemon: false });
		const tasks = await sessionTasks(sessionId, groupNames);
		if (shuttingDown || footerSessionId !== sessionId) return;
		// Reload adoption lives in Delivery.reconcile (pure classification);
		// the host performs the resulting effects (fresh waiters, adopted
		// deliveries). Entries for a *different* session are left alone.
		performEffects(deliveryHost().reconcile(tasks, sessionId));
		const active = tasks.filter(isActiveTask);
		performEffects(deliveryHost().observe(tasks, sessionId, "reconcile", false));
		applyFooter(tasks);
		if (notifyActive && active.length > 0) {
			ctx.ui.notify(
				`bg-tasks: ${active.length} background task${active.length === 1 ? " is" : "s are"} still running from a previous Pi process. Use bg_task action=list to inspect them.`,
				"warning",
			);
		}
	} catch {
		// Startup remains non-blocking; tool calls report actionable errors.
	}
}

function stopFooter(): void {
	if (footerTimer) clearInterval(footerTimer);
	footerTimer = null;
	if (followUpFlushTimer) clearTimeout(followUpFlushTimer);
	followUpFlushTimer = null;
	footerEmptyPolls = 0;
	footerRefreshQueued = false;
	lastDispatchAt = 0;
	deliveryHost().shutdown();
	if (settleTimer) clearTimeout(settleTimer);
	settleTimer = null;
	lastFooterText = undefined;
	footerContext?.ui.setStatus("bg-tasks", undefined);
	footerContext = null;
	footerSessionId = null;
	footerPollInFlight = false;
}

function resultText(text: string, details: unknown = {}): ToolResult {
	return { content: [{ type: "text", text: modelText(text) }], details };
}

function errorResult(error: unknown): ToolResult {
	const message = error instanceof Error ? error.message : String(error);
	return {
		content: [{ type: "text", text: modelText(`bg_task error: ${message}`) }],
		details: { error: message },
		isError: true,
	};
}

// Flush shortly after completion/output capture. Pi queues follow-up messages
// received while streaming and consumes them when the current run settles, so
// waiting for idle here only adds latency (especially for subagents).
const FOLLOW_UP_FLUSH_MS = 0;
let followUpFlushTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleFollowUpFlush(): void {
	if (followUpFlushTimer) return;
	followUpFlushTimer = setTimeout(() => {
		followUpFlushTimer = null;
		const host = deliveryHost();
		if (shuttingDown || host.flushable().length === 0 || !extensionPi) return;
		flushSettledNotifies();
		void refreshFooter();
	}, FOLLOW_UP_FLUSH_MS);
}
/** Thin shim: Delivery owns the settled queue; the host schedules flushes. */
function queueSettledNotify(task: PueueTask, sessionId: string, live: PueueTask[] = []): void {
	deliveryHost().enqueueFollowUp(task, sessionId, live);
	scheduleFollowUpFlush();
}
export type ChainInputOptions = {
	maxTasks?: number;
	maxLines?: number;
	maxCharsPerBlock?: number;
};

// Per-block byte budget for assembled chain input (coderabbit finding 4):
// line caps alone cannot bound a JSON log with megabyte lines. Total stays
// bounded by maxTasks * per-block (default 10 x 4k = 40k).
export const CHAIN_BLOCK_MAX_CHARS = 4_000;

// Scoped Details "Chain inputs" row (plan Next §5): one summary line per
// upstream link in topo order — `#id status · command preview → output
// first line` + instruction. Blob-only (Delivery-owned stamped output);
// the overlay never re-reads the daemon log. Mirrors the linkFrom*
// silent-vs-chainId rule (plain `silent` excluded, `chainId` non-tail
// included); still-running predecessors render honest `output pending`.
export function chainInputSummaries(
	task: PueueTask,
	sessionId: string | undefined,
	maxTasks: number = graphMaxTasks(),
): Array<{ id: number; line: string }> {
	if (!sessionId) return [];
	const readers = {
		readLabel: (numericId: number) => {
			const blob = deliveryHost().blob(numericId);
			if (blob?.sessionId !== sessionId) return undefined;
			return {
				chainAfter: blob.chainAfter,
				chainId: blob.chainId,
				isTail: blob.isTail,
				completionInstruction: blob.completionInstruction,
				onCompletion: blob.onCompletion,
				isTerminalSuccess: (blob.result ?? "success") === "success",
			};
		},
		readPending: (numericId: number) => {
			const blob = deliveryHost().blob(numericId);
			return blob?.sessionId === sessionId ? blob : undefined;
		},
		readSnapshot: (_numericId: number) => undefined,
	};
	const { ordered } = collectAncestors(task, readers, maxTasks);
	const out: Array<{ id: number; line: string }> = [];
	for (const id of ordered) {
		const blob = deliveryHost().blob(id);
		if (blob?.sessionId !== sessionId) continue;
		// Non-terminal predecessors (no stamped result yet) are still
		// running: show pending, never a success default.
		const terminal = blob.result !== undefined;
		if (terminal && blob.result !== "success") continue;
		if (blob.onCompletion === "silent" && !blob.chainId) continue;
		const cmd = (blob.command ?? "").split("\n")[0]!.slice(0, 60);
		const usable = typeof blob.output === "string" ? blob.output.split("\n").filter((line) => line.trim() !== "") : [];
		const firstLine = usable[0]?.slice(0, 80) ?? (terminal ? "(no output)" : "output pending");
		const status = blob.result ?? "pending";
		const note = blob.completionInstruction ? ` · ${blob.completionInstruction.slice(0, 60)}` : "";
		out.push({ id, line: `#${id} ${status} · ${cmd} → ${firstLine}${note}` });
	}
	return out;
}

// Subagent chain-input (plan.md Next §1, input side): when a SUBAGENT
// successor dispatches with `after:` deps, collect the ancestors' pueue
// logs as a prompt prefix — the same `<task-N>` blocks the tail push
// renders, bounded the same way (LOG_LINES/link, graphMaxTasks cap +
// truncation marker, failed/silent/vanished excluded — all inside
// buildGraph). Bash successors get nothing (no env/stdin mutation).
//
// Reads are daemon-side by necessity (input collection happens at
// dispatch, before the predecessors complete — stamped blobs don't exist
// yet; the R2Q2 tail-time verdict covers the push path only). The
// multi-id `pueue log` bug (one active id in the set poisons the finished
// ones with an I/O error) forces one call PER id — never batch. Cost is
// bounded: ≤10 daemon calls per subagent dispatch, best-effort (a missing
// log means "no context yet", never a dispatch failure).
export async function collectChainInput(
	sessionId: string | undefined,
	afterList: readonly number[],
	chainId: string | undefined,
	options: ChainInputOptions = {},
): Promise<string[]> {
	if (!sessionId || afterList.length === 0 || !afterList.every((id) => Number.isSafeInteger(id) && id >= 0)) return [];
	const maxTasks = options.maxTasks ?? graphMaxTasks();
	const maxLines = options.maxLines ?? graphMaxLines();
	const host = deliveryHost();
	const pseudoTail = { id: -1, label: `pi-session:${sessionId};completion:follow-up;chain:${afterList.join(",")}${chainId ? `;chainid:${chainId}` : ""}` } as PueueTask;
	const readers = {
		readLabel: (numericId: number) => {
			const blob = host.blob(numericId);
			if (blob?.sessionId !== sessionId) return undefined;
			return {
				chainAfter: blob.chainAfter,
				chainId: blob.chainId,
				isTail: blob.isTail,
				completionInstruction: blob.completionInstruction,
				onCompletion: blob.onCompletion,
				isTerminalSuccess: (blob.result ?? "success") === "success",
			};
		},
		readPending: (numericId: number) => {
			const blob = host.blob(numericId);
			return blob?.sessionId === sessionId ? blob : undefined;
		},
		readSnapshot: (_numericId: number) => undefined,
	};
	const { ordered, truncated } = collectAncestors(pseudoTail, readers, maxTasks);
	if (ordered.length === 0) return [];
	// One daemon read per id (multi-id batching is poisoned — see above).
	// Blobs are ALSO consulted: a predecessor that already delivered has a
	// stamped blob, which wins over the daemon read.
	const outputs = new Map<number, string>();
	await Promise.all(ordered.map(async (id) => {
		const stamped = host.blob(id)?.output;
		if (typeof stamped === "string" && stamped) { outputs.set(id, stamped); return; }
		const live = await captureTaskOutput(id);
		if (live) outputs.set(id, live);
	}));
	const blocks: string[] = [];
	for (const id of ordered) {
		const blob = host.blob(id);
		if (blob?.sessionId !== sessionId) continue;
		// Dispatch-time collection runs before predecessors complete, so a
		// blob without a stamped result is non-terminal: skip it rather
		// than reporting success (the tail push covers it at completion).
		if (blob.result === undefined) continue;
		if (blob.result !== "success") continue;
		if (blob.onCompletion === "silent" && !blob.chainId) continue;
		const raw = outputs.get(id) ?? "";
		// Subagent ancestors log a Pi --mode json event stream: extract
		// the final assistant text (bounded) instead of embedding raw JSON.
		// Old blobs lack the marker and safely take the raw path.
		const shaped = raw && blob.subagentAgent ? (extractSubagentFinalOutput(raw) ?? raw) : raw;
		const tail = shaped ? boundedText(shaped.split("\n").slice(-maxLines).join("\n"), options.maxCharsPerBlock ?? CHAIN_BLOCK_MAX_CHARS, `task-${id} output`) : "";
		const after = (blob.chainAfter ?? []).length > 0
			? [`    <after>${(blob.chainAfter ?? []).map((dep) => `pueue:${dep}`).join(",")}</after>`]
			: [];
		blocks.push(
			`  <task-${id}>`,
			`    <status>${escapeXml(blob.result)}</status>`,
			`    <command>${escapeXml(blob.command ?? "")}</command>`,
			...(tail ? [`    <output>${escapeXml(tail)}</output>`] : []),
			...(blob.completionInstruction ? [`    <completion-instruction>${escapeXml(blob.completionInstruction)}</completion-instruction>`] : []),
			...after,
			`  </task-${id}>`,
		);
	}
	if (truncated) blocks.push(`  <truncated>ancestry exceeds ${maxTasks} tasks — see bg_task status per id</truncated>`);
	return blocks;
}
// Batch log read: ONE `pueue log` call for up to N ids. Safe for the
// KNOWN-TERMINAL set only: the multi-id bug poisons finished outputs when
// an ACTIVE id shares the call (active logs aren't flushed to disk yet).
// Returns outputs keyed by id; ids missing from the map have no log yet.
async function captureTaskOutputs(numericIds: readonly number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	if (numericIds.length === 0) return out;
	const unique = [...new Set(numericIds)];
	try {
		const logResult = await runPueue(["log", "--json", "--lines", String(LOG_LINES), ...unique.map(String)]);
		if (logResult.code !== 0 || !logResult.stdout.trim()) return out;
		const logs = parseJson<Record<string, { output?: string }>>(logResult, "pueue log");
		for (const id of unique) {
			const output = logs[String(id)]?.output;
			if (typeof output === "string" && output) out.set(id, output);
		}
	} catch {
		// Best-effort only: a missing log means "no context yet", not a dispatch failure.
	}
	return out;
}
async function captureTaskOutput(numericId: number): Promise<string | undefined> {
	try {
		const logResult = await runPueue(["log", "--json", "--lines", String(LOG_LINES), String(numericId)]);
		if (logResult.code !== 0 || !logResult.stdout.trim()) return undefined;
		const logs = parseJson<Record<string, { output?: string }>>(logResult, "pueue log");
		const output = logs[String(numericId)]?.output;
		return typeof output === "string" && output ? output : undefined;
	} catch {
		return undefined;
	}
}
// Delivery observability (deterministic-delivery fix, 2026-09-25):
// counters for send vs confirm, visible in BG_TASKS_DEBUG + bg_task list.
// Receipt ledger (plan row 7): per-id trace queued → sent → confirmed |
// superseded | dropped. Trace only — delivery truth stays file-backed in
// delivery.ts (pending/outbox); the ledger may lose history on /reload.
let bgTasksSends = 0;
let bgTasksConfirms = 0;
let bgTasksFlushes = 0;
const receiptLedger = new ReceiptLedger(50, footerDebug);
let hostGateway: HostGateway | null = null;
/** One wake mapping (Lavish §2b): kind implies turn, no call site
 * decides triggerTurn inline. followUp → turn; notify/vanish/
 * superseded → terminal-visible, no turn; silent → no send. */
export function wakeFor(kind: DeliveryKind): { triggerTurn: boolean } {
	return kind === "followUp" ? { triggerTurn: true } : { triggerTurn: false };
}
function bindHostGateway(pi: ExtensionAPI, ctx: { sessionManager: { getSessionId(): string }; isIdle(): boolean }): void {
	const send = (content: string, details: unknown, kind: DeliveryKind) => {
		pi.sendMessage(
			{ customType: "bg-tasks-notification", content, display: true, details },
			{ deliverAs: "followUp", ...wakeFor(kind) },
		);
	};
	hostGateway = {
		sendFollowUp: (content, details) => send(content, details, "followUp"),
		sendNotify: (content, details) => send(content, details, "immediate"),
		setFooter: (text) => footerContext?.ui.setStatus("bg-tasks", text),
		notifyUI: (message, level) => footerContext?.ui.notify(message, level),
		getSessionId: () => ctx.sessionManager.getSessionId(),
		isIdle: () => ctx.isIdle(),
	};
}
function clearHostGateway(): void {
	hostGateway = null;
}
export function bgTasksDeliveryStats(): { sends: number; confirms: number; flushes: number; queued: number } {
	return { sends: bgTasksSends, confirms: bgTasksConfirms, flushes: bgTasksFlushes, queued: deliveryHost().flushable().length };
}
// Every queued completion must request a turn. If the first send finds Pi
// idle, it starts streaming immediately; subsequent sends in this same batch
// then need to enter Pi's follow-up queue. triggerTurn:false instead becomes
// context-only when streaming and is not guaranteed another model response.
function flushSettledNotifies(): void {
	const host = deliveryHost();
	const entries = host.flushable();
	if (entries.length === 0 || !extensionPi) return;
	bgTasksFlushes++;
	// Receipt per entry (plan row 7 trace): queued at flush start so a
	// later supersede (restart-before-flush) has something to mark.
	const receipts = new Map<number, string>();
	for (const entry of entries) {
		receipts.set(entry.numericId, receiptLedger.enqueue("followUp", entry.sessionId, entry.numericId).id);
	}
	flushFollowUpBatch(
		entries,
		(entry) => {
			sendFollowUpNotify(entry.task, entry.sessionId, entry.live ?? [], entry.output);
			const rid = receipts.get(entry.numericId);
			if (rid) receiptLedger.mark(rid, "sent");
		},
		(entry) => {
			bgTasksSends++;
			host.confirmFollowUp(entry.sessionId, entry.numericId, entry.output, entry.result);
			const rid = receipts.get(entry.numericId);
			if (rid) receiptLedger.mark(rid, "confirmed");
			bgTasksConfirms++;
		},
		(entry, error) => {
			const rid = receipts.get(entry.numericId);
			if (rid) receiptLedger.mark(rid, "dropped", error instanceof Error ? error.message : String(error));
			footerDebug(`settled flush failed pueue:${entry.numericId}: ${error instanceof Error ? error.message : String(error)}`);
		},
	);
	// A send failure leaves that entry and everything after it unconfirmed;
	// re-arm the idle path so the next attempt cannot be stranded.
	if (host.flushable().length > 0) scheduleFollowUpFlush();
}
function sendFollowUpNotify(task: PueueTask, sessionId: string, live: PueueTask[] = [], capturedOutput?: string): void {
	// Row-7 through-path: settled flush goes through the bound gateway so
	// all Pi sends share one seam; direct extensionPi is the fallback only
	// when the gateway is unbound (pre-session_start edge). Wake via
	// wakeFor: followUp always requests a turn.
	const send = hostGateway
		? (content: string, details: unknown) => hostGateway!.sendFollowUp(content, details)
		: extensionPi
			? (content: string, details: unknown) => extensionPi!.sendMessage(
					{ customType: "bg-tasks-notification", content, display: true, details },
					{ deliverAs: "followUp", ...wakeFor("followUp") },
				)
			: null;
	if (!send) throw new Error("extension host unavailable");
	sendFollowUpBody(task, sessionId, live, capturedOutput, send);
}
function sendFollowUpBody(task: PueueTask, sessionId: string, live: PueueTask[], capturedOutput: string | undefined, send: (content: string, details: unknown) => void): void {
	if (!extensionPi && !hostGateway) throw new Error("extension host unavailable");
	const meta = taskMetadata(task);
	const status = taskState(task);
	const normalized = normalizeTask(task, sessionId);
	const note = typeof meta.completionInstruction === "string" && meta.completionInstruction ? meta.completionInstruction : undefined;
	const subagentResult = meta.subagentAgent
		? extractSubagentFinalOutput(capturedOutput)
		: undefined;
	// Classify-time snapshot rides the settled entry (covers held links that
	// never queue): thread it into the readers so the walk sees live labels.
	const readers = chainGraphReaders(sessionId);
	const liveById = new Map(live.map((t) => [t.id, t]));
	const baseLabel = readers.readLabel;
	const baseSnapshot = readers.readSnapshot;
	const graph = buildGraph(task, sessionId, {
		readLabel: (id) => {
			const daemonTask = liveById.get(id);
			if (daemonTask) {
				const m = taskMetadata(daemonTask);
				const s = taskState(daemonTask);
				return {
					chainAfter: m.chainAfter,
					chainId: m.chainId,
					isTail: m.isTail,
					completionInstruction: typeof m.completionInstruction === "string" ? m.completionInstruction : undefined,
					onCompletion: m.onCompletion,
					isTerminalSuccess: s.state === "done" && s.result === "success",
				};
			}
			return baseLabel(id);
		},
		readPending: readers.readPending,
		readSnapshot: (id) => liveById.get(id) ?? baseSnapshot(id),
	}, { maxTasks: graphMaxTasks(), maxLines: LOG_LINES, escapeXml });
	const body = [
		"<background-task-notification>",
		`  <task-id>${escapeXml(normalized.id)}</task-id>`,
		`  <status>${escapeXml(status.state)}</status>`,
		...(status.result ? [`  <result>${escapeXml(status.result)}</result>`] : []),
		...(status.exitCode === undefined ? [] : [`  <exit-code>${status.exitCode}</exit-code>`]),
		...(normalized.age ? [`  <age>${escapeXml(normalized.age)}</age>`] : []),
		`  <command>${escapeXml(normalized.command)}</command>`,
		...(note ? [`  <completion-instruction>${escapeXml(note)}</completion-instruction>`] : []),
		...graph,
		...formatSubagentResultBlock(subagentResult, escapeXml),
		...(subagentResult ? [`  <instruction>Review the subagent result and continue the user's task.</instruction>`] : []),
		`  <instruction>Use bg_task action=status id=${escapeXml(normalized.id)} to inspect recent output if needed.</instruction>`, 
		"</background-task-notification>",
	].join("\n");
	send(body, normalized);
}
/**
 * Bulk chain restart (stateless A): restart the root + its downstream
 * closure in topo upstream-first order (a reversed restart re-queues
 * behind `--after` and dies `FailedDependency` — probe 19). Each id
 * reuses the single-restart path (label-preserving `-i`,
 * resetForRestart + noteDispatch + stampDaemonCreatedAt + waiter).
 * Mode `failed` (red chain): only `done` failed/FailedDependency links
 * — active/success/stopped skipped. Mode `all` (green re-run): every
 * `done` non-stopped link, success included (logs overwritten — the
 * modal names it). One `statusSnapshot` after the loop batches
 * `daemonCreatedAt` (closes the checkVanish N-window without N
 * round-trips). Reload mid-loop is crash-consistent: re-invoke
 * re-derives the remainder (~0 LoC resume).
 */
async function restartClosure(
	tasks: PueueTask[],
	sessionId: string | undefined,
	groupName: string,
	rootId: number,
	signal: AbortSignal | undefined,
	mode: "failed" | "all" = "failed",
): Promise<number[]> {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const readers = {
		scanSession: () => tasks.map((task) => task.id),
		readDeps: (id: number) => {
			const found = byId.get(id);
			if (!found) return undefined;
			if (!sessionId || taskSessionIdOf(found) !== sessionId) return undefined;
			return taskMetadata(found).chainAfter;
		},
	};
	const { ordered } = collectDescendants(rootId, readers, graphMaxTasks());
	const host = deliveryHost();
	const restarted: number[] = [];
	for (const id of [rootId, ...ordered]) {
		const found = byId.get(id);
		if (!found) continue;
		if (!sessionId || taskSessionIdOf(found) !== sessionId) continue;
		const current = taskState(found);
		if (current.state !== "done") continue;
		// `failed` mode: success downstream stays valid until the human
		// asks (re-run-success is single `restart`, never bulk).
		// FailedDependency is a real member of the failed closure — pueue
		// maps it to `Failed(_)`, so isFailedTask already covers it.
		// Stopped links re-run in both modes (daemon accepts `restart -i`
		// on any done task). `all` mode (green re-run): every done link.
		if (id !== rootId && mode === "failed" && !isFailedTask(found) && !isStoppedResult(current.result)) continue;
		const restart = await runPueue(["restart", "-i", String(id)], signal);
		if (restart.code !== 0) throw cliError(restart, "pueue restart");
		// Supersede-instead-of-drop (plan row 7): a queued-but-unflushed
		// note for this id (e.g. its kill note) becomes one coalesced
		// note on the new run instead of vanishing silently. File-backed
		// truth still moves via resetForRestart; receipts are trace only.
		const superseded = receiptLedger.supersede(sessionId ?? "", id, "restarted");
		host.resetForRestart(sessionId ?? "", id);
		if (superseded > 0 && sessionId) {
			sendSupersededNote(sessionId, id, "superseded by restart", String(found.command || ""));
		}
		const meta = taskMetadata(found);
		host.noteDispatch(sessionId, id, {
			group: found.group || groupName,
			onCompletion: meta.onCompletion,
			command: String(found.command || "").slice(0, 200),
			queuedAt: Date.now(),
			chainAfter: meta.chainAfter,
			chainId: meta.chainId,
			isTail: meta.isTail,
			completionInstruction: meta.completionInstruction,
			...(typeof meta.subagentAgent === "string" ? { subagentAgent: meta.subagentAgent } : {}),
		});
		spawnCompletionWaiter(sessionId, id);
		restarted.push(id);
	}
	// One batched createdAt stamp for the whole closure (single `1×
	// statusSnapshot` re-read inside stampDaemonCreatedAt covers N ids).
	// Best-effort: a stamp miss only risks a vanish note, never a lost wake.
	for (const id of restarted) void stampDaemonCreatedAt(groupName, id);
	return restarted;
}

// ChainGraph readers (Step 2, R2Q3 verdict): three injected callbacks.
// Labels supply edges + notes (daemon truth), blobs supply stamped output
// (Delivery owns capture), snapshots supply live task truth. Wired here,
// owned there — the graph never imports a store.
//
// R2 live fix: readLabel/readSnapshot consult the daemon snapshot first.
// Held links never enter the settled queue, so a flushable-only reader is
// blind to exactly the links the graph exists to render. Daemon truth is
// synchronous here (sendFollowUpNotify runs inside poll/waiter snapshots).
function chainGraphReaders(_sessionId: string) {
	const host = deliveryHost();
	// Snapshot sources, richest first: the classify-time daemon snapshot
	// (carried on the settled entry — covers held links that never queue),
	// then the settled entry's own task. Blob/label paths cover the rest.
	const snapshotOf = (numericId: number): PueueTask | undefined => {
		for (const entry of host.flushable()) {
			if (entry.numericId === numericId && entry.live) {
				const found = entry.live.find((t) => t.id === numericId);
				if (found) return found;
			}
		}
		for (const entry of host.flushable()) {
			if (entry.numericId === numericId) return entry.task;
		}
		return undefined;
	};
	const labelOf = (task: PueueTask) => {
		const meta = taskMetadata(task);
		const status = taskState(task);
		return {
			chainAfter: meta.chainAfter,
			chainId: meta.chainId,
			isTail: meta.isTail,
			completionInstruction: typeof meta.completionInstruction === "string" ? meta.completionInstruction : undefined,
			onCompletion: meta.onCompletion,
			isTerminalSuccess: status.state === "done" && status.result === "success",
		};
	};
	return {
		readLabel: (numericId: number) => {
			const daemonTask = snapshotOf(numericId);
			if (daemonTask) return labelOf(daemonTask);
			return undefined;
		},
		readPending: (numericId: number) => host.blob(numericId),
		readSnapshot: (numericId: number) => snapshotOf(numericId),
	};
}
// Flat-graph chain context (plan.md item 1): MOVED to chain-graph.ts
// (Step 2). Legacy builders below are deprecated shims; new code calls
// buildGraph in chain-graph.ts.
// Kept as deprecated shims so external imports don't break; new code calls
// buildGraph with injected readers. Removal candidate once C3 lands.
/** @deprecated Use buildGraph from chain-graph.ts. */
const CHAIN_GRAPH_MAX_TASKS = graphMaxTasks();
/** @deprecated Use graphMaxTasks from chain-graph.ts. */
function chainGraphMax(): number {
	return graphMaxTasks();
}
/** @deprecated Use buildGraph from chain-graph.ts. */
function chainGraphBlock(task: PueueTask, sessionId: string): string[] | null {
	const out = buildGraph(task, sessionId, chainGraphReaders(sessionId), { maxTasks: 1, maxLines: LOG_LINES, escapeXml });
	return out.length > 0 ? out : null;
}
/** @deprecated Tail-time log reads were removed per the R2Q2 verdict (Delivery owns capture). */
function readTailLogSync(_numericId: number): string | undefined {
	return undefined;
}
/** @deprecated Use buildGraph from chain-graph.ts. */
function boundedGraphOutput(numericId: number, _sessionId: string): string[] {
	const pending = deliveryHost().blob(numericId);
	const output = typeof pending?.output === "string" ? pending.output : "";
	if (!output) return [];
	const out = output.split("\n").slice(-LOG_LINES).join("\n");
	return [`    <output>${escapeXml(out)}</output>`];
}
/** @deprecated Use buildGraph from chain-graph.ts. */
function buildChainGraph(tail: PueueTask, sessionId: string): string[] {
	return buildGraph(tail, sessionId, chainGraphReaders(sessionId), { maxTasks: graphMaxTasks(), maxLines: LOG_LINES, escapeXml });
}

function manualStopBody(task: PueueTask, meta: { subagentAgent?: string }, normalized: Record<string, unknown>): string {
	const status = taskState(task);
	const lines = [
		"<background-task-notification>",
		`  <task-id>${escapeXml(normalized["id"])}</task-id>`,
		`  <status>${escapeXml(status.state)}</status>`,
		...(status.result ? [`  <result>${escapeXml(status.result)}</result>`] : []),
		...(typeof normalized["age"] === "string" ? [`  <age>${escapeXml(normalized["age"])}</age>`] : []),
		`  <note>${escapeXml(manualStopNote(task, meta, normalized))}</note>`,
		"</background-task-notification>",
	];
	return lines.join("\n");
}

function manualStopNote(task: PueueTask, meta: { subagentAgent?: string }, normalized: Record<string, unknown>): string {
	const id = normalized["id"];
	const command = normalized["command"];
	const age = normalized["age"];
	const target = meta.subagentAgent
		? `${String(id)} (subagent ${meta.subagentAgent})`
		: `${String(id)} (${String(command ?? "").slice(0, 80)})`;
	const ageSuffix = typeof age === "string" && age ? ` after ${age}` : "";
	return `${target} was manually stopped by the user${ageSuffix}. It may be incomplete or no longer needed. Inspect partial output via bg_task action=status id=${String(id)} if the result matters for your next step, otherwise move forward. Do not auto-restart unless asked.`;
}

function configureCompletionNotifier(pi: ExtensionAPI): void {
	extensionPi = pi;
	completionNotifier = (task, sessionId) => {
		const host = deliveryHost();
		const meta = taskMetadata(task);
		const silenced = host.isSilent(sessionId, task.id);
		// Silent tasks never notify — but record delivery so later passes
		// don't retry them. Legacy `hold` (decode-only, U6) rides the same
		// path: no park, no claim, just silent-with-output. Throw-free by
		// construction; the throw below is defensive (pi.sendMessage is
		// sync in practice).
		if ((meta.onCompletion === "silent" || meta.onCompletion === "hold") && !silenced) {
			host.confirmSilent(sessionId, task.id);
			return;
		}
		// Pi's core queues followUp/triggerTurn messages while streaming and
		// consumes them when the active agent run settles. Send through that
		// queue as soon as output capture completes instead of holding the
		// completion until an agent_settled event or the short flush timer.
		if (!silenced && meta.onCompletion === "follow-up") {
			// Thread the classify-time daemon snapshot (Delivery attaches it
			// to the followUp effect) so the ChainGraph walk sees live
			// labels for held links that never enter the settled queue.
			queueSettledNotify(task, sessionId, followUpLiveSnapshot(sessionId, task.id));
			return;
		}
		const status = taskState(task);
		const normalized = normalizeTask(task, sessionId);
		const note = typeof meta.completionInstruction === "string" && meta.completionInstruction ? meta.completionInstruction : undefined;
		const lines: string = [
			"<background-task-notification>",
			`  <task-id>${escapeXml(normalized.id)}</task-id>`,
			`  <status>${escapeXml(status.state)}</status>`,
			...(status.result ? [`  <result>${escapeXml(status.result)}</result>`] : []),
			...(status.exitCode === undefined ? [] : [`  <exit-code>${status.exitCode}</exit-code>`]),
			...(normalized.age ? [`  <age>${escapeXml(normalized.age)}</age>`] : []),
			`  <command>${escapeXml(normalized.command)}</command>`,
			...(note ? [`  <completion-instruction>${escapeXml(note)}</completion-instruction>`] : []),
			`  <instruction>Use bg_task action=status id=${escapeXml(normalized.id)} to inspect recent output if needed.</instruction>`,
			"</background-task-notification>",
		].join("\n");
		const bodyText = silenced
			? manualStopBody(task, meta, normalized)
			: lines;
		try {
			// Lavish §2b: wake intent via wakeFor — follow-up turns, notify
			// and silenced manual-stop notes do not. One mapping, no
			// inline triggerTurn decisions at call sites.
			const wantsTurn = !silenced && meta.onCompletion === "follow-up";
			const kind = wantsTurn ? ("followUp" as const) : ("immediate" as const);
			pi.sendMessage(
				{ customType: "bg-tasks-notification", content: bodyText, display: true, details: normalized },
				{ deliverAs: "followUp", ...wakeFor(kind) },
			);
		} catch (error) {
			console.error(
				`[bg-tasks] completion notification failed for ${normalized.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
			// Re-throw so deliverImmediate() leaves the delivered state
			// untouched and the next pass (waiter/poll/catch-up) retries
			// instead of stranding the task as observed-done.
			throw error;
		}
	};
}

async function handleAction(
	action: Action,
	command: string | undefined,
	idText: string | undefined,
	scope: Scope | undefined,
	sessionId: string | undefined,
	workingDirectory: string,
	onCompletion: CompletionMode,
	completionInstruction: string | undefined,
	afterIds: string | undefined,
	chainParam: string | undefined,
	tailMarked: boolean | undefined,
	signal: AbortSignal | undefined,
	priority: number | undefined,
	delay: string | undefined,
	bulk: boolean | undefined,
): Promise<ToolResult> {
	const groupNames = sessionId ? await resolveSessionGroups(sessionId, signal) : [GROUP];
	const groupName = groupNames[0]!;
	if (action === "start") {
		const cmd = command?.trim() || "";
		if (!cmd) return resultText("bg_task start requires a `command`.");
		if (isDangerousCommand(cmd)) {
			return resultText(
				`bg_task refused: command contains a destructive or orphan-escape pattern (e.g. rm -rf, sudo, setsid, tmux new-session, screen -d). These create processes that pueue cannot stop or that may cause data loss. Use the bash tool interactively if this is intended. Command: ${cmd.slice(0, 120)}`,
			);
		}
		const instructionForLabel = (completionInstruction || "").slice(0, 300).replace(/;/g, ",");
		const afterList = parseAfterIds(afterIds);
		// Chain-first (U2): `chain:"new"` mints once here; later links pass
		// the minted id. Non-tail chain links force silent (KTD2) — the race
		// disappears because a link never allowed a wake can never notify.
		let chainId: string | undefined;
		const chainParsed = parseChainParam(chainParam);
		if (chainParsed?.kind === "new") chainId = mintChainId();
		else if (chainParsed?.kind === "id") chainId = chainParsed.id;
		const isTail = tailMarked === true && chainId !== undefined;
		const effectiveOnCompletion = chainId && !isTail ? ("silent" as const) : onCompletion;
		const suppressedNote = chainId && !isTail && onCompletion !== "silent"
			? ` (chain ${chainId} non-tail: wake forced silent)`
			: "";
		const baseLabel = sessionLabel(sessionId, effectiveOnCompletion);
		const labelParts = [baseLabel ?? `pi-session:${sessionId};completion:${effectiveOnCompletion}`];
		if (instructionForLabel) labelParts.push(`note:${instructionForLabel}`);
		if (afterList.length > 0) labelParts.push(`chain:${afterList.join(",")}`);
		if (chainId) labelParts.push(`chainid:${chainId}`);
		if (isTail) labelParts.push("tail:1");
		const label = labelParts.join(";");
		const addArgs = [
			"add", "--print-task-id", "--group", groupName, "--working-directory", workingDirectory,
			...(afterList.length > 0 ? ["--after", ...afterList.map(String)] : []),
			...priorityArgs(parsePriority(priority)),
			...delayArgs(parseDelay(delay)),
			...(label ? ["--label", label] : []), "--", cmd,
		];
		// In-lock duplicate close (the `tool_call` hook→`pueue add` race):
		// the same live-daemon check runs atomically with the add inside
		// the group lock, so two same-text submits cannot both pass. The
		// memory map alone would miss a duplicate queued by a concurrent
		// turn (the daemon allows same text — proven 199/200 DUP_BG_PROBE).
		// Both-running only: syncBackgroundPolicy filters to isActiveTask,
		// so a finished same-text task stays a legitimate retry.
		const add = await ensureGroupAndRun(groupName, async () => {
			try {
				const live = await sessionTasks(sessionId, groupNames, signal);
				syncBackgroundPolicy(live);
			} catch {
				// Daemon read failed: fall back to the memory map below.
			}
			const raced = executionPolicy.findBackground(cmd);
			if (raced) return { raced } as const;
			return { added: await runPueue(addArgs, signal) } as const;
		}, signal);
		if ("raced" in add) return resultText(duplicateBackgroundReason(add.raced));
		if (add.added.code !== 0) throw cliError(add.added, "pueue add");
		const addResult = add.added;
		const match = addResult.stdout.match(/\d+/);
		if (!match) throw new Error(`pueue add returned no task id: ${addResult.stdout.trim()}`);
		const numericId = Number(match[0]);
		const host = deliveryHost();
		host.markQueued(sessionId ?? "", numericId, "queued");
		noteTaskDispatched();
		// U5-removed: no hold claims. Chain-first links need none — the
		// label (chainid/tail) is truth at classify time.
		// Persist before the waiter: a /reload between dispatch and
		// completion must not orphan the notify (waiters are in-memory).
		// chainAfter + completionInstruction ride along so the tail builder
		// can render the flat ancestry graph without daemon reads.
		const delayExpr = parseDelay(delay);
		host.noteDispatch(sessionId, numericId, { group: groupName, onCompletion: effectiveOnCompletion, command: cmd.slice(0, 200), queuedAt: Date.now(), chainAfter: afterList, chainId, isTail, completionInstruction, ...(delayExpr !== undefined ? { delay: delayExpr } : {}) });
		void stampDaemonCreatedAt(groupName, numericId);
		// Approach B (Next §6): delayed tasks sit Stashed — `pueue wait -q`
		// blocks forever on them (rc=124), so skip the waiter; the poll /
		// settle flush delivers at terminal, same as reload-orphan adoption.
		if (delayExpr === undefined) spawnCompletionWaiter(sessionId, numericId);
		await refreshFooter();
		// Fire-and-forget catch-up: a fast task may already be terminal.
		// No await — the tool result must return immediately.
		void catchUpTransitions(sessionId);
		const state = await statusSnapshot(signal, groupName);
		const task = Object.values(state.tasks || {}).find((item) => item.id === numericId);
		// Tier 1 capacity + Tier 2 stalled (passive, queued-only, no polling):
		// derived `age=now-startedAt` at read time, sorted longest→shortest.
		// Only when THIS dispatch lands queued (running>=parallel 16) — the
		// backpressure signal that triage is needed. Silent skipped, queued
		// never stalls. No footer, no list, no timer.
		const allTasks = Object.values(state.tasks || {});
		const capacityLine = task && taskState(task).state === "queued"
			? capacityText(allTasks, groupName, state.groups)
			: "";
		let stallLine = "";
		if (task && taskState(task).state === "queued") {
			const stall = stallSummary(
				allTasks.filter((candidate) => candidate.group === groupName),
				Date.now(),
				// Legacy `hold` (dispatch removed U5/U6) still exists in daemon
				// metadata; keep it hidden from stall triage alongside silent.
				(candidate) => taskMetadata(candidate).onCompletion === "silent" || taskMetadata(candidate).onCompletion === "hold",
				(candidate) => !!taskMetadata(candidate).subagentAgent,
			);
			if (stall.stalled.length > 0) {
				const threshLabel = STALL_COMMAND_MS === STALL_AGENT_MS
					? `>${formatStallAge(STALL_COMMAND_MS)}`
					: `>${formatStallAge(STALL_COMMAND_MS)} shell, >${formatStallAge(STALL_AGENT_MS)} agent`;
				stallLine = `\nstalled (${threshLabel} — ${stall.stalled.length}): ${stall.stalled.map((entry) => `pueue:${entry.id} ${formatStallAge(entry.ageMs)} ${String(entry.command).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 60)}`).join("; ")}`;
			}
		}
		const normalized = task
			? normalizeTask(task, sessionId)
			: { id: displayId(numericId), state: "queued", owner: "current-session", onCompletion };
		await refreshFooter();
		return resultText(
			`Started background task ${displayId(numericId)} [${normalized.state}] with onCompletion=${effectiveOnCompletion}${suppressedNote}${chainId ? ` chain=${chainId}${isTail ? " (tail)" : ""}` : ""}${delayExpr !== undefined ? ` delayed until "${delayExpr}"` : ""} (group: ${groupName}).${capacityLine}${stallLine}\ncommand: ${cmd}\nUse bg_task action=status id=${displayId(numericId)} to check on it.`,
			{ task: normalized },
		);
	}

	await ensureReady(signal);
	if (action === "cleanup") {
		const cleanup = await cleanupInactiveGroups(new Set(sessionId ? groupNames : []), signal);
		const removed = cleanup.removed.length ? `\nRemoved: ${cleanup.removed.join(", ")}` : "";
		const preserved = cleanup.preserved.length
			? `\nPreserved active groups: ${cleanup.preserved.map((item) => `${item.group} (${item.activeTasks} active)`).join(", ")}`
			: "";
		const errors = cleanup.errors.length ? `\nErrors: ${cleanup.errors.join("; ")}` : "";
		return resultText(
			`Cleanup complete. Removed ${cleanup.removed.length} inactive group${cleanup.removed.length === 1 ? "" : "s"}.${removed}${preserved}${errors}`,
			{ cleanup },
		);
	}
	const listScope: Scope = scope || "session";
	const state = await allStatusSnapshot(signal);
	const tasks = action === "list"
		? scopedTasks(state, listScope, sessionId, undefined, workingDirectory)
		: scopedTasks(state, "session", sessionId);
	if (action === "list") {
		const scopeLabel = listScope === "session" ? "current session" : listScope === "directory" ? "current directory" : "all bg-tasks tasks";
		if (tasks.length === 0) {
			await refreshFooter();
			return resultText(`No background tasks in the ${scopeLabel}.`, { tasks: [], scope: listScope });
		}
		const normalized = tasks.map((task) => normalizeTask(task, sessionId));
		await refreshFooter();
		const lines = normalized.map((task) => {
			const age = task.age ? ` age=${task.age}` : "";
			const exit = task.exitCode === undefined ? "" : ` exit=${task.exitCode}`;
			const state = `${task.state}${task.result ? `/${task.result}` : ""}`;
			return `  ${task.id} [${state}]${age}${exit} :: ${String(task.command).slice(0, 100)}`;
		});
		// Pending-ack visibility (deterministic-delivery fix): how many
		// queued notifies are still unacked. If this stays >0 across
		// settles, the flush path (not delivery) is stuck — observable
		// without guessing.
		const stats = bgTasksDeliveryStats();
		const ackLine = stats.queued > 0 ? `\npending-ack: ${stats.queued} queued notify(ies) unacked (sent=${stats.sends} confirmed=${stats.confirms} flushes=${stats.flushes})` : "";
		// Receipt trace (plan row 7): per-id last state so "where did my
		// reply go" is a lookup, not a five-file hunt. Session-scoped.
		const recent = receiptLedger.list(sessionId).slice(-8);
		const receiptLine = recent.length > 0
			? `\nreceipts: ${recent.map((r) => `${r.taskId}=${r.state}${r.reason ? `(${r.reason})` : ""}`).join(", ")}`
			: "";
		return resultText(`Background tasks (${tasks.length}, ${scopeLabel}):\n${lines.join("\n")}${ackLine}${receiptLine}`, { tasks: normalized, scope: listScope, delivery: stats });
	}

	const numericId = taskId(idText);
	if (numericId === null) return resultText(`Unknown task id: ${idText || "(none)"}. Use action=list to see tasks.`);
	const task = tasks.find((item) => item.id === numericId);
	if (!task) return resultText(`Unknown task id: ${idText}. Use action=list to see tasks in the ${groupName} group.`);
	if (action === "kill") {
		const current = taskState(task);
		if (current.state === "done") return resultText(`Task ${displayId(numericId)} is already terminal (${current.result || "done"}).`, { task: normalizeTask(task, sessionId) });
		const operation = current.state === "queued" || current.state === "stashed" ? "remove" : "kill";
		const kill = await stopTask(numericId, current.state, signal, task.group || groupName);
		if (kill.code !== 0) throw cliError(kill, `pueue ${operation}`);
		const after = await statusSnapshot(signal, task.group || groupName);
		const killed = Object.values(after.tasks || {}).find((item) => item.id === numericId) || task;
		await refreshFooter();
		return resultText(`${operation === "remove" ? "Cancelled" : "Killed"} task ${displayId(numericId)}.`, { task: normalizeTask(killed, sessionId) });
	}
	if (action === "restart") {
		const current = taskState(task);
		if (current.state !== "done") {
			return resultText(`pueue:${numericId} is ${current.state} \u2014 only done tasks can be restarted.`, { task: normalizeTask(task, sessionId) });
		}
		// Stopped (killed/removed/cancelled) is restartable: the daemon
		// accepts `restart -i` on any done task and the label (chain
		// edges included) is preserved — killing a root no longer
		// orphans its chain with no recovery path.
		const restartedIds = bulk
			? await restartClosure(tasks, sessionId, groupName, numericId, signal)
			: await restartClosure(tasks.filter((item) => item.id === numericId), sessionId, groupName, numericId, signal);
		await refreshFooter();
		void catchUpTransitions(sessionId);
		// Structured payload must reflect the post-restart state: the `task`
		// snapshot above is pre-restart (done), so re-read the daemon and
		// normalize that — otherwise callers see done while text says queued.
		const after = await statusSnapshot(signal, task.group || groupName);
		const restarted = Object.values(after.tasks || {}).find((item) => item.id === numericId) || task;
		const bulkNote = restartedIds.length > 1
			? ` + downstream ${restartedIds.slice(1).map(displayId).join(", ")} (upstream-first)`
			: "";
		return resultText(
			`Restarted background task ${displayId(numericId)} [queued] (in-place, group: ${task.group || groupName})${bulkNote}. Previous log overwritten. Use bg_task action=status id=${displayId(numericId)} to check on it.`,
			{ task: normalizeTask(restarted, sessionId) },
		);
	}

	const logResult = await runPueue(["log", "--json", "--lines", String(LOG_LINES), String(numericId)], signal);
	let output = "";
	if (logResult.code === 0 && logResult.stdout.trim()) {
		try {
			const logs = parseJson<Record<string, { output?: string }>>(logResult, "pueue log");
			output = logs[String(numericId)]?.output || "";
		} catch {
			output = "";
		}
	}
	output = modelText(output);
	await refreshFooter();
	const normalized = normalizeTask(task, sessionId);
	const stateHere = `${normalized.state}${normalized.result ? ` (${normalized.result})` : ""}`;
	return resultText(
		`Task ${displayId(numericId)}: ${stateHere}${normalized.age ? `, age ${normalized.age}` : ""}${normalized.exitCode === undefined ? "" : `, exit ${normalized.exitCode}`}\ncommand: ${normalized.command}\n--- tail (${LOG_LINES} lines) ---\n${output || "(no output yet)"}`,
		{ task: normalized, output, logLines: LOG_LINES },
	);
}

const TOOL_DESCRIPTION =
	"Manage session-associated background shell tasks through Pueue. " +
	'action="start" submits command only when it is not already being run in the foreground or by another background task; onCompletion defaults to "follow-up" and may be "silent" or "notify". ' +
	'action="list" shows current-session tasks by default; scope="directory" shows managed tasks in the current directory across sessions, and scope="all" shows all managed tasks. ' +
	'action="status" with id returns state and recent output. ' +
	'action="kill" with id terminates a task. action="restart" with id re-runs a finished task in place (same id, log overwritten; done success/failed plus stopped killed/removed/cancelled). action="cleanup" removes inactive managed session groups while preserving groups with active tasks. Terminal transitions notify the current LLM with task metadata and a status retrieval instruction, without embedding logs. ' +
	'Tasks survive /reload but are stopped on deliberate session exit or replacement. ' +
	"Pueue owns persistence; no Pi task files are created.";

export default function (pi: ExtensionAPI) {
	Subagent.registerSubagent(pi);
	configureCompletionNotifier(pi);

	pi.on("tool_call", async (event, ctx) => {
		const command = executionCommand(event.toolName, event.input);
		if (!command) return;

		if (event.toolName === "bg_task") {
			const siblingForeground = foregroundCommandsInCurrentAssistant(ctx).has(command);
			const foreground = executionPolicy.findForeground(command);
			if (siblingForeground || foreground) {
				return {
					block: true,
					reason: "Foreground execution has priority. Do not also submit this command as a background task.",
				};
			}
			// Authoritative duplicate check: live daemon state, not the
			// memory map alone (the map is only as fresh as the last
			// syncBackgroundPolicy; the daemon happily duplicates same
			// text — proven pueue:199/200 DUP_BG_PROBE). Both-running only:
			// a finished task with the same text is a legitimate retry.
			try {
				const sessionId = ctx.sessionManager.getSessionId();
				const groupNames = sessionId ? sessionGroups(sessionId) : [GROUP];
				const tasks = await sessionTasks(sessionId, groupNames, ctx.signal);
				syncBackgroundPolicy(tasks);
			} catch {
				// Daemon unavailable: fall back to the memory map below.
			}
			const duplicate = executionPolicy.findBackground(command);
			if (duplicate) {
				return {
					block: true,
					reason: duplicateBackgroundReason(duplicate),
				};
			}
			return;
		}

		if (event.toolName !== "bash" && event.toolName !== "powershell") return;
		const sessionId = ctx.sessionManager.getSessionId();
		const groupNames = sessionId ? sessionGroups(sessionId) : [GROUP];
		try {
			const tasks = await sessionTasks(sessionId, groupNames, ctx.signal);
			syncBackgroundPolicy(tasks);
		} catch {
			// Pueue being unavailable must not prevent normal foreground tools.
		}
		const background = executionPolicy.findBackground(command);
		if (!background) return;
		const stopped = await stopConflictingBackground(background, sessionId, groupNames, ctx.signal);
		if (!stopped) {
			return {
				block: true,
				reason: "A matching background task is still active and could not be stopped safely. Use bg_task action=kill before running this command in the foreground.",
			};
		}
		ctx.ui.notify("Stopped the duplicate background task; continuing in the foreground.", "info");
	});

	pi.on("tool_execution_start", (event) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			executionPolicy.beginForeground(event.toolCallId, executionCommand(event.toolName, event.args));
			return;
		}
		if (event.toolName === "bg_task") executionInputs.set(event.toolCallId, event.args);
	});

	pi.on("tool_execution_end", (event) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			executionPolicy.endForeground(event.toolCallId);
			return;
		}
		if (event.toolName === "bg_task") {
			const command = executionCommand(event.toolName, executionInputs.get(event.toolCallId));
			const id = backgroundTaskId(event.result);
			executionInputs.delete(event.toolCallId);
			if (command && id !== undefined) executionPolicy.rememberBackground(id, command);
		}
	});

	pi.on("session_start", async (event, ctx) => {
		shuttingDown = false;
		deliveryHost().beginSession();
		// A reload mid-flight must not strand queued follow-ups: the old
		// process may have queued notifies whose agent_settled fires here.
		// Kept (not cleared) so reconcile-adopted terminal tasks still
		// deliver; flushSettledNotifies re-sends on success-mark only.
		executionPolicy.clear();
		executionInputs.clear();
		configureCompletionNotifier(pi);
		// Host gateway holds no state (plan row 7 reload rule): rebind
		// the Pi adapter every session_start, null it on shutdown.
		bindHostGateway(pi, ctx);
		footerContext = { ...(ctx as unknown as FooterContext), isIdle: () => ctx.isIdle() };
		const sessionId = ctx.sessionManager.getSessionId();
		footerSessionId = sessionId;
		const missing: string[] = [];
		if (!getPueueBin()) missing.push("pueue");
		if (!getPueuedBin()) missing.push("pueued");
		if (missing.length) {
			ctx.ui.notify(`bg-tasks: missing ${missing.join(" and ")}. Install Pueue and ensure both binaries are on PATH.`, "warning");
		} else {
			void reconcileSession(ctx as FooterContext, sessionId, event.reason !== "reload");
		}
	});

	pi.on("agent_settled", async (_event) => {
		if (shuttingDown || deliveryHost().flushable().length === 0) return;
		flushSettledNotifies();
		await refreshFooter();
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		shuttingDown = true;
		completionNotifier = null;
		extensionPi = null;
		clearHostGateway();
		deliveryHost().shutdown();
		// seenFinishedTasks intentionally survives: a reload must not resurrect
		// `done` badges the user already acknowledged — same rule as the
		// reference seenTaskIds set.
		executionPolicy.clear();
		executionInputs.clear();
		stopFooter();
		if (event.reason === "reload") return;
		const groupNames = sessionId
			? await resolveSessionGroups(sessionId, undefined, { startDaemon: false })
			: [GROUP];
		const cleanup = sessionId
			? await stopSessionTasks(sessionId, groupNames)
			: { stopped: 0, failures: [] as string[] };
		if (sessionId) forgetSessionGroup(sessionId);
		if (cleanup.failures.length > 0) {
			console.error(`[bg-tasks] session cleanup failed: ${cleanup.failures.join("; ")}`);
			if (ctx.hasUI) ctx.ui.notify(`bg-tasks: could not stop ${cleanup.failures.length} background task${cleanup.failures.length === 1 ? "" : "s"}. Use scope="all" to inspect them.`, "warning");
		}
	});

	if (typeof pi.registerCommand === "function") pi.registerCommand("tasks", {
		description: "Open the current session's background task overlay",
		handler: async (_args: string, ctx: ExtensionCommandContext) => {
			const sessionId = ctx.sessionManager.getSessionId();
			const groupNames = sessionId ? await resolveSessionGroups(sessionId) : [GROUP];
			const groupName = groupNames[0]!;
			try {
				await ensureReady();
				await ctx.ui.custom<void>(
					(tui, theme, _keybindings, done) => new TaskInspector(
						theme,
						done,
						async () => sessionTasks(sessionId, groupNames),
						async (task) => {
								const result = await runPueue(["log", "--json", "--lines", String(LOG_LINES), String(task.id)]);
								if (result.code !== 0) throw cliError(result, "pueue log");
								if (!result.stdout.trim()) return "";
								const logs = parseJson<Record<string, { output?: string }>>(result, "pueue log");
								return logs[String(task.id)]?.output || "";
						},
						async (task, silent) => {
								const state = taskState(task);
								if (!isActiveTask(task)) return;
								if (silent) deliveryHost().markSilent(sessionId, task.id);
								const operation = state.state === "queued" || state.state === "stashed" ? "remove" : "kill";
								const result = await stopTask(task.id, state.state, undefined, task.group || groupName);
								if (result.code !== 0) throw cliError(result, `pueue ${operation}`);
							},
							async (task) => {
								const current = taskState(task);
								if (current.state !== "done" || isStoppedResult(current.result)) return;
								const result = await runPueue(["restart", "-i", String(task.id)]);
								if (result.code !== 0) throw cliError(result, "pueue restart");
								const host = deliveryHost();
								host.resetForRestart(sessionId, task.id);
								const meta = taskMetadata(task);
								host.noteDispatch(sessionId, task.id, {
									group: task.group || groupName,
									onCompletion: meta.onCompletion,
									command: String(task.command || "").slice(0, 200),
									queuedAt: Date.now(),
									chainAfter: meta.chainAfter,
									chainId: meta.chainId,
									isTail: meta.isTail,
									completionInstruction: meta.completionInstruction,
									...(typeof meta.subagentAgent === "string" ? { subagentAgent: meta.subagentAgent } : {}),
								});
								void stampDaemonCreatedAt(task.group || groupName, task.id);
								spawnCompletionWaiter(sessionId, task.id);
								await refreshFooter();
							},
							// Bulk `b`: forward closure restart (upstream-first) for
							// the diamond case. Mode comes from the offered
							// modal (`failed` red, `all` green re-run).
							async (task, mode) => {
								const live = await sessionTasks(sessionId, groupNames);
								const restarted = await restartClosure(live, sessionId, groupName, task.id, undefined, mode);
								await refreshFooter();
								return restarted;
							},
						tui.requestRender.bind(tui),
						async (successfulOnly: boolean) => {
								const before = await sessionTasks(sessionId, groupNames);
								const beforeDone = before.filter((t) => taskState(t).state === "done").map((t) => t.id);
								const args = successfulOnly
									? ["clean", "--successful-only", "--group", groupName]
									: ["clean", "--group", groupName];
								const result = await runPueue(args);
								if (result.code !== 0) throw cliError(result, "pueue clean");
								// Pueue removes finished tasks, so mark them seen: the footer
									// `done` badge clears on next poll.
								for (const id of beforeDone) markFinishedSeen(sessionId, id);
								// Count remaining finished tasks to report cleared total.
								const after = await sessionTasks(sessionId, groupNames);
								return after.filter((t) => taskState(t).state === "done").length;
							},
							// Scoped Chain-inputs row (plan Next §5): blob-only
							// stamped output, no daemon read; non-chain tasks
							// render no row.
							(task) => chainInputSummaries(task, sessionId),
					),
					{ overlay: true, overlayOptions: { anchor: "center", width: "85%", minWidth: 60, maxHeight: "80%", margin: 1, visible: (termWidth) => termWidth >= 60 } },
				);
			} catch (error) {
				ctx.ui.notify(`bg-tasks: could not open overlay: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
		},
	});

	pi.registerTool({
		name: "bg_task",
		label: "Background Task",
		description: TOOL_DESCRIPTION,
		promptSnippet: "Start a long-running shell command as a durable background task; default onCompletion=follow-up wakes a follow-up turn, so yield instead of polling",
		promptGuidelines: [
			"Prefer bg_task over the bash tool for commands expected to run for a long time, such as test suites, dev servers, watchers, builds, long migrations, or sleeps. Use the foreground bash tool for short, interactive, output-dependent steps where the next answer needs the immediate result.",
			"Use action=\"start\" to submit a command, then keep working or end the turn; do not poll. With onCompletion=\"follow-up\" (the default), the terminal state is delivered automatically and starts a follow-up agent turn. Do not call bash sleep, bg_task action=status, or bg_task action=list merely to wait for completion.",
			"Treat the completion notification as durable terminal truth. Do not call bg_task action=status to reconfirm it. Call action=status with the task id only when the user explicitly asks for an update, when onCompletion was set to \"silent\" or \"notify\", or when the notification itself says output inspection is needed.",
			"One owner per command: the tool blocks duplicate foreground and background runs of the same command in the same session. If a command is already running in the foreground or as a background task, start a different command or inspect the existing one first.",
			"onCompletion controls the wake-up, not the task itself. \"follow-up\" (default) starts a follow-up agent turn on completion; \"notify\" shows a terminal notification without a turn; \"silent\" never notifies (one-off task). Forward chains use chain:\"new\" on the first link and chain:\"<id>\" + tail:true on the tail; non-tail links are forced silent by construction. completionInstruction appends direction to the completion notification for both tools. Chain with chain:\"<id>\" plus after:\"pueue:1, pueue:2\" for fan-in; any dep failure fails the chain. Use \"silent\" or \"notify\" only when you deliberately want to handle completion yourself; otherwise leave the default.",
			"Use bg_task action=list, action=status, action=kill, or action=cleanup to manage tasks and inactive groups, not repeated starts. action=list lists the current session's tasks (scope=\"directory\" or scope=\"all\" broadens it); action=status returns state and recent output; action=kill cancels a queued or running task.",
			"Commands run via /bin/sh (dash on Debian/Ubuntu), not bash. Bash-specific syntax like process substitution <( ), arrays arr=(a b), [[ ]], declare, or coproc will fail silently. Use bash -c \"...\" to wrap bash-specific commands.",
			"Failure convention (docs only; pueue stays fail-fast): commands continue past failure INSIDE one task via shell — `cmd1; cmd2` or `cmd1 || true; cmd2`. Agents stop on failure via bare after: (daemon fails the chain); diagnose from the tail notification, then re-dispatch with pasted logs. Retry a flaky link with `pueue restart --in-place`.",
			"Python stdout is line-buffered when run through pueue (stdout is a pipe, not a TTY). Use python3 -u or set PYTHONUNBUFFERED=1 for reliable output capture in status and log output.",
			"Commands that detach from the process group (setsid, tmux new-session -d, screen -dmS, os.setsid(), start_new_session=True) create orphans that pueue cannot stop and will survive session shutdown. These are blocked by the danger-patterns guard; use the bash tool interactively if a detached process is intentional.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			action: Type.Enum({ start: "start", status: "status", kill: "kill", list: "list", cleanup: "cleanup", restart: "restart" } as const),
			bulk: Type.Optional(Type.Boolean({ description: "Bulk restart: with action=restart on a failed chain root, also restart the failed downstream closure upstream-first (default false: root only)." })),
			priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: "Queue priority 0-100 (higher runs sooner when slots free). Default 0." })),
			delay: Type.Optional(Type.String({ description: "One-shot delay before enqueue (pueue date expression: \"10 seconds\", \"3h\", \"2026-04-01T18:30:00\"). Task sits Stashed until the delay elapses, then runs. Completion wakes on the next idle flush." })),
			command: Type.Optional(Type.String({ description: "Shell command to submit (required for start)" })),
			id: Type.Optional(Type.String({ description: "Task id such as pueue:42 (required for status/kill)" })),
			onCompletion: Type.Optional(Type.Enum({ silent: "silent", notify: "notify", "follow-up": "follow-up" } as const, { description: "Wake mode: whether/how the agent wakes on completion. silent: never notify (one-off). notify: terminal notification without a turn. follow-up (default): start a follow-up turn. Forward chains: chain:\"new\" then chain:\"<id>\" + tail:true; non-tail forced silent." })),
			completionInstruction: Type.Optional(Type.String({ description: "Instruction appended to the completion notification (e.g. 'if failed, stop research'). The notification already carries status/result/exit-code; branch inside this instruction." })),
			scope: Type.Optional(Type.Enum({ session: "session", directory: "directory", all: "all" } as const, { description: "List scope: current session (default), current directory, or all bg-tasks tasks" })),
			after: Type.Optional(Type.String({ description: "Chain after pueue ids (e.g. after:\"pueue:72, pueue:73\"). Task starts only after all deps succeed; any dep failure fails it. Pair with chain:\"<id>\" for fan-in." })),
			chain: Type.Optional(Type.String({ description: "Forward chain: chain:\"new\" mints a chain for the first link; chain:\"<id>\" joins it on later links. Non-tail links are forced silent (stated in the result); mark the tail with tail:true." })),
			tail: Type.Optional(Type.Boolean({ description: "Tail marker for a forward chain link: only the tail may wake the agent. Omit or false on non-tail links." })),
		}),
		renderCall(args, theme, context) {
			const action = typeof args?.action === "string" ? args.action : "?";
			const id = typeof args?.id === "string" ? ` id=${args.id}` : "";
			const scope = typeof args?.scope === "string" ? ` scope=${args.scope}` : "";
			const completion = typeof args?.onCompletion === "string" ? ` onCompletion=${args.onCompletion}` : "";
			const after = typeof args?.after === "string" && args.after ? ` after=${args.after.slice(0, 60)}` : "";
			const chain = typeof args?.chain === "string" && args.chain ? ` chain=${args.chain.slice(0, 24)}${args.tail === true ? " (tail)" : ""}` : "";
			const instruction = typeof args?.completionInstruction === "string" && args.completionInstruction ? ` instruction=${args.completionInstruction.slice(0, 50)}` : "";
			const command = typeof args?.command === "string" ? ` ${args.command.slice(0, 80)}` : "";
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(theme.fg("toolTitle", theme.bold("bg_task ")) + theme.fg("accent", action) + theme.fg("muted", id + scope + completion + instruction + after + chain + command));
			return text;
		},
		renderResult(result, options, theme, context) {
			const isError = (result as { isError?: boolean }).isError === true;
			const status = isError ? theme.fg("error", "error") : theme.fg("success", "ok");
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			if (!options.expanded) {
				text.setText(theme.fg("muted", `[${status}]`));
				return text;
			}
			const body = (result.content || []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
			text.setText(`[${status}]${body ? `\n\n${body}` : ""}`);
			return text;
		},
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const action = params.action as Action;
			const sessionId = ctx.sessionManager.getSessionId();
			if (!["start", "status", "kill", "list", "cleanup", "restart"].includes(action)) return errorResult(`unknown action "${String(params.action)}"`);
			try {
				return await handleAction(action, params.command as string | undefined, params.id as string | undefined, params.scope as Scope | undefined, sessionId, ctx.sessionManager.getCwd(), parseCompletionMode(params.onCompletion), typeof params.completionInstruction === "string" ? params.completionInstruction : undefined, typeof params.after === "string" ? params.after : undefined, typeof params.chain === "string" ? params.chain : undefined, typeof params.tail === "boolean" ? params.tail : undefined, signal, typeof params.priority === "number" ? params.priority : undefined, typeof params.delay === "string" ? params.delay : undefined, params.bulk === true);
			} catch (error) {
				return errorResult(error);
			}
		},
	});
}
