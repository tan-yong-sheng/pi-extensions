// runner.ts — the background-subagent child process.
//
// Seam: this module is the child half of the dispatch contract. The parent
// (subagents/subagent.ts, switched over by the dispatch ticket) spawns this
// file with the SAME argv the current `pi --mode json -p` child gets, so the
// PTY wrapper, the prompt file, and every flag keep their meaning. What the
// runner adds over a bare CLI call is ownership of the session: it builds the
// session through Pi's documented SDK surface, subscribes to its events, and
// writes the JSON event stream the extension's log readers already parse.
//
// The JSON event projection lives in ./json-event-port.ts (see also
// docs/specs/subagent-control-channel.md, "The child's log stays
// byte-compatible").
//
// SDK touch: this file is one of the runner-side SDK seams the control-channel
// work adds (the ADR-0001 amendment ticket records the budget). The surface
// stays mechanical: parse the same argv, build services + runtime, prompt
// once, project events, dispose. No rendering, no delivery, no daemon logic.
//
// Control-channel seam (#98): when the parent dispatches this runner it
// injects PI_AGENT_INBOX — the path of a per-run control inbox it minted.
// The runner REFUSES to start without it: a silently unsteerable child is
// worse than a visible dispatch failure. #98's watch is deliberately a
// no-op beyond confirming the inbox is usable (open + close-on-exit): the
// steer/follow-up consume loop lands in #99/#100. What this proves is the
// parent/runner path agreement — the directory the parent minted is the
// directory the runner opens — and the startup race is already won by the
// file inbox itself: a request written before the runner starts sits in
// the lanes and is still there when the watch attaches.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
import {
	closeControlInboxIfEmpty,
	consumeControlInbox,
	CONTROL_LANES,
	controlInboxClosed,
	createControlInboxAt,
	type ControlLane,
} from "./control-inbox.ts";

import { projectEvent } from "./json-event-port.ts";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { planLaneBatches } from "./lane-batch.ts";
import {
	AgentSessionRuntime,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createAgentSessionFromServices,
	getAgentDir,
	hasTrustRequiringProjectResources,
	parseArgs,
	ProjectTrustStore,
	resolveCliModel,
	SessionManager,
	SettingsManager,
	type AgentSessionEvent,
	type AgentSession,
	type AgentSessionRuntimeDiagnostic,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
	type ExtensionCommandContextActions,
} from "@earendil-works/pi-coding-agent";

// Re-exported: the JSON projection stays part of this module's surface.
export { projectEvent };


export type RunnerSessionSpec =
	| { kind: "memory" } // --no-session: in-memory, nothing persisted
	| { kind: "open"; path: string } // --session <path>: resume/append that file
	| { kind: "create" }; // default: new session file under the cwd's session dir

export interface RunnerPlan {
	cwd: string;
	/** First positional message — the prompt the child runs once. */
	initialMessage: string | undefined;
	/** Remaining positional messages, prompted in order after the first. */
	messages: string[];
	session: RunnerSessionSpec;
	/** Caller-chosen session id (--session-id); applied to in-memory and new
	 * sessions, and used to detect an existing local session like the CLI. */
	sessionId?: string;
	model?: string;
	provider?: string;
	thinking?: ThinkingLevel;
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	sessionDir?: string;
	agentDir: string;
	/** --approve / --no-approve: explicit project-trust override. */
	trustOverride?: boolean;
	/** Unknown flags, forwarded to extensions as flag values (parity with the
	 * CLI's `extensionFlagValues`). */
	extensionFlagValues?: Map<string, boolean | string>;
}

/** `pi -p` semantics for the session flags the dispatch actually emits:
 * `--no-session` → in-memory, `--session <path>` → open that file, otherwise
 * a fresh session file (the CLI default). `--session` args from this
 * extension are always absolute fork paths; a bare id resolves through
 * SessionManager's exact-id lookup (the prefix/global search the CLI does is
 * interactive-adjacent and never produced by the dispatch). */
function resolveSessionSpec(
	parsed: ReturnType<typeof parseArgs>,
	cwd: string,
	sessionDir: string | undefined,
): RunnerSessionSpec {
	if (parsed.noSession) return { kind: "memory" };
	if (parsed.session) {
		const arg = parsed.session;
		if (arg.includes("/") || arg.includes("\\") || arg.endsWith(".jsonl")) {
			return { kind: "open", path: resolveRunnerPath(arg, cwd) };
		}
		const found = SessionManager.findById(cwd, arg, sessionDir);
		if (found) return { kind: "open", path: found };
		throw new RunnerUsageError(`No session found matching '${arg}'`);
	}
	return { kind: "create" };
}

export class RunnerUsageError extends Error {}

/** Resolve a CLI path argument against the runner cwd — the same semantics
 * the SDK's internal resolvePath gives the CLI (absolute stays, relative
 * joins the cwd). Kept local because the SDK helper is not a root export and
 * node:path.resolve's right-to-left order is a footgun here. */
function resolveRunnerPath(input: string, cwd: string): string {
	return isAbsolute(input) ? resolve(input) : resolve(cwd, input);
}

/** The CLI's session-dir precedence: --session-dir, then
 * PI_CODING_AGENT_SESSION_DIR, then the settings manager's configured dir.
 * Undefined falls through to SessionManager's per-cwd default. */
function resolveSessionDir(parsed: ReturnType<typeof parseArgs>, cwd: string): string | undefined {
	if (parsed.sessionDir) return resolveRunnerPath(parsed.sessionDir, cwd);
	const envDir = process.env.PI_CODING_AGENT_SESSION_DIR;
	if (envDir) return envDir;
	return SettingsManager.create(cwd).getSessionDir();
}

export function buildRunnerPlan(argv: string[], cwd: string): RunnerPlan {
	const parsed = parseArgs(argv);
	for (const d of parsed.diagnostics) {
		if (d.type === "error") throw new RunnerUsageError(d.message);
	}
	if (parsed.fileArgs.length > 0) {
		// @file expansion lives in the CLI's file processor, which is not part
		// of the public SDK surface. The dispatch never emits @file args (the
		// task is a single positional message); refuse loudly rather than
		// silently dropping content the caller meant to send.
		throw new RunnerUsageError("runner does not support @file arguments");
	}
	if (parsed.fork || parsed.continue || parsed.resume) {
		throw new RunnerUsageError("runner supports only --session <path> and --no-session");
	}
	const agentDir = getAgentDir();
	const sessionDir = resolveSessionDir(parsed, cwd);
	const [initialMessage, ...messages] = parsed.messages;
	return {
		cwd,
		initialMessage,
		messages,
		session: resolveSessionSpec(parsed, cwd, sessionDir),
		sessionId: parsed.sessionId,
		model: parsed.model,
		provider: parsed.provider,
		thinking: parsed.thinking,
		tools: parsed.tools,
		excludeTools: parsed.excludeTools,
		noTools: parsed.noTools ? "all" : parsed.noBuiltinTools ? "builtin" : undefined,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		sessionDir,
		agentDir,
		trustOverride: parsed.projectTrustOverride,
		extensionFlagValues: parsed.unknownFlags.size > 0 ? parsed.unknownFlags : undefined,
	};
}

//
// Mirrors resolveProjectTrusted's no-UI path (dist/core/project-trust.js):
// stored decision wins; without trust-requiring resources the project is
// trusted by default; otherwise the global defaultProjectTrust decides, and
// "ask" cannot be answered without a UI so it resolves untrusted. The one
// case not replicated is an extension's `project_trust` event vote — that
// needs the loaded extensions result, which only exists after services are
// built. A subagent child cwd with trust-requiring resources AND a
// trust-voting extension is the residual gap; it resolves untrusted, which
// is the safe direction (project resources simply don't load).

export function resolveRunnerProjectTrust(cwd: string, agentDir: string, trustOverride?: boolean): boolean {
	if (trustOverride !== undefined) return trustOverride;
	const store = new ProjectTrustStore(agentDir);
	if (!hasTrustRequiringProjectResources(cwd)) return store.get(cwd) ?? true;
	const decision = store.get(cwd);
	if (decision !== null) return decision;
	const probe = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	return probe.getDefaultProjectTrust() === "always";
}


function buildSessionManager(plan: RunnerPlan): SessionManager {
	const newSessionOptions = plan.sessionId !== undefined ? { id: plan.sessionId } : undefined;
	switch (plan.session.kind) {
		case "memory":
			return SessionManager.inMemory(plan.cwd, newSessionOptions);
		case "open":
			return SessionManager.open(plan.session.path, plan.sessionDir);
		case "create": {
			// CLI parity: an explicit --session-id that already exists locally
			// opens that session instead of failing the create.
			if (plan.sessionId !== undefined) {
				const existing = SessionManager.findById(plan.cwd, plan.sessionId, plan.sessionDir);
				if (existing) return SessionManager.open(existing, plan.sessionDir);
			}
			return SessionManager.create(plan.cwd, plan.sessionDir, newSessionOptions);
		}
	}
}

async function resolveSessionOptions(
	plan: RunnerPlan,
	services: Awaited<ReturnType<typeof createAgentSessionServices>>,
): Promise<{
	model?: Parameters<typeof createAgentSessionFromServices>[0]["model"];
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
	diagnostics: { type: "info" | "warning" | "error"; message: string }[];
}> {
	const diagnostics: { type: "info" | "warning" | "error"; message: string }[] = [];
	let model: Parameters<typeof createAgentSessionFromServices>[0]["model"];
	let thinkingLevel: ThinkingLevel | undefined;
	if (plan.model) {
		const resolved = resolveCliModel({
			cliProvider: plan.provider,
			cliModel: plan.model,
			cliThinking: plan.thinking,
			modelRuntime: services.modelRuntime,
		});
		if (resolved.warning) diagnostics.push({ type: "warning", message: resolved.warning });
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
			return { thinkingLevel: plan.thinking, tools: plan.tools, excludeTools: plan.excludeTools, noTools: plan.noTools, diagnostics };
		}
		model = resolved.model;
		if (!plan.thinking && resolved.thinkingLevel) thinkingLevel = resolved.thinkingLevel;
	}
	if (plan.thinking) thinkingLevel = plan.thinking;
	return { model, thinkingLevel, tools: plan.tools, excludeTools: plan.excludeTools, noTools: plan.noTools, diagnostics };
}

export async function createRunnerRuntime(plan: RunnerPlan): Promise<AgentSessionRuntime> {
	const sessionManager = buildSessionManager(plan);
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager: sm, sessionStartEvent }) => {
		const projectTrusted = resolveRunnerProjectTrust(cwd, agentDir, plan.trustOverride);
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: plan.extensionFlagValues,
			resourceLoaderOptions: {
				systemPrompt: plan.systemPrompt,
				appendSystemPrompt: plan.appendSystemPrompt,
			},
		});
		const { resourceLoader } = services;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [...services.diagnostics];
		const extensionsResult = resourceLoader.getExtensions();
		for (const { path, error } of extensionsResult.errors) {
			diagnostics.push({ type: "error", message: `Failed to load extension "${path}": ${error}` });
		}
		for (const { path, warning } of extensionsResult.warnings ?? []) {
			diagnostics.push({ type: "warning", message: `Extension package "${path}": ${warning}` });
		}
		const sessionOptions = await resolveSessionOptions(plan, services);
		diagnostics.push(...sessionOptions.diagnostics);
		const created = await createAgentSessionFromServices({
			services,
			sessionManager: sm,
			sessionStartEvent,
			model: sessionOptions.model,
			thinkingLevel: sessionOptions.thinkingLevel,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
		});
		const result: CreateAgentSessionRuntimeResult = { ...created, services, diagnostics };
		return result;
	};
	return createAgentSessionRuntime(createRuntime, {
		cwd: plan.cwd,
		agentDir: plan.agentDir,
		sessionManager,
	});
}


export interface RunnerSession {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	prompt(text: string): Promise<void>;
	bindExtensions(bindings: Parameters<AgentSession["bindExtensions"]>[0]): Promise<void>;
	readonly sessionManager: { getHeader(): unknown };
	steer(text: string): Promise<unknown>;
	followUp(text: string): Promise<unknown>;
	/** The agent's queued-message run (#100): AgentSession.agent.continue()
	 * runs whatever followUp() parked — the same call the session's own
	 * settle loop uses to drain its queues. Required, not optional: without
	 * it a drained follow-up would be claimed from the inbox and never
	 * produce a turn, which is exactly the failure this lane exists to
	 * prevent. */
	agent: {
		continue(): Promise<void>;
		hasQueuedMessages(): boolean;
		/** The messages the next continue() would run. Used only to detect
		 * a queue that did not move — it returns a fresh array each call,
		 * so compare content, never identity. */
		peekQueuedMessages(): readonly unknown[];
	};
}

export interface RunnerIO {
	write(line: string): void;
	error(line: string): void;
}

async function attachSession(
	session: RunnerSession,
	runtime: AgentSessionRuntime,
	io: RunnerIO,
): Promise<() => void> {
	const agentSession = session as unknown as AgentSession;
	const commandContextActions: ExtensionCommandContextActions = {
		waitForIdle: () => agentSession.waitForIdle(),
		newSession: (options) => runtime.newSession(options),
		fork: async (entryId, options) => {
			const result = await runtime.fork(entryId, options);
			return { cancelled: result.cancelled };
		},
		navigateTree: async (targetId, options) => {
			const result = await agentSession.navigateTree(targetId, options);
			return { cancelled: result.cancelled };
		},
		switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
		reload: () => agentSession.reload(),
	};
	await agentSession.bindExtensions({
		mode: "json",
		commandContextActions,
		onError: (err) => {
			io.error(`Extension error (${err.extensionPath}): ${String(err.error)}`);
		},
	});
	return agentSession.subscribe((event) => {
		const projected = projectEvent(event);
		if (projected === undefined) return;
		io.write(JSON.stringify(projected));
	});
}

// The runner drains ONLY the steer lane while the session runs; the
// follow-up lane stays pending for the exit drain (#100). Delivery is a
// bounded-interval poll, not fs.watch: the inbox is a handful of tiny
// files under a tmp root that may sit on a network filesystem where
// inotify/fsevents coverage is unreliable, and a missed event there means
// a silently dropped correction. 250 ms is far below human reaction time
// and invisible next to multi-second model turns; the poll is a readdir +
// a couple of stats, cheap enough to run for the life of the child.

export const STEER_WATCH_POLL_MS = 250;

/** Hard bound on the exit drain's continue() passes. Hitting it fails the
 * run instead of exiting 0. */
export const MAX_QUEUE_DRAIN_PASSES = 64;

export const MAX_CLOSE_BUDGET_MS = 3_000;

export const CLOSE_LOCK_TIMEOUT_MS = 1_000;

export const CLOSE_RETRY_MS = 250;

interface CloseTiming {
	/** The whole close phase's budget, in milliseconds. */
	budgetMs: number;
	/** How long a single close attempt waits for the inbox lock. */
	lockTimeoutMs: number;
	/** Delay between close retries. */
	retryMs: number;
	/** Start the close phase: one deadline for the drain and the fallback close. */
	begin(): void;
	/** Milliseconds left in the budget, floored at zero. */
	remaining(): number;
	/** Milliseconds left, or a fresh budget when the close phase never began. */
	remainingOrFresh(): number;
}

/** The close phase's timing, derived from one budget.
 *
 * One deadline covers the WHOLE close phase — the exit drain and the fallback
 * close that follows it — so the budget bounds the CLOSE, not the turn: the
 * deadline is set when the close phase BEGINS, not when the runner starts
 * (the drain runs after a model turn that takes seconds to minutes).
 *
 * The budget must exceed one attempt's lock wait, otherwise the first attempt
 * could not even complete, so the per-attempt timeout and the retry delay are
 * capped at half the budget. Every attempt is additionally bounded by what is
 * LEFT of the budget, so a failure lands within the budget rather than after
 * it.
 *
 * `budgetMs` is a test override: a test that holds the inbox lock forever does
 * not have to wait out the production budget to prove the drain gives up. */
function deriveCloseTiming(budgetMs = MAX_CLOSE_BUDGET_MS): CloseTiming {
	const lockTimeoutMs = Math.min(CLOSE_LOCK_TIMEOUT_MS, Math.floor(budgetMs / 2));
	const retryMs = Math.min(CLOSE_RETRY_MS, Math.floor(budgetMs / 2));
	let deadline = 0;
	return {
		budgetMs,
		lockTimeoutMs,
		retryMs,
		begin(): void {
			deadline = Date.now() + budgetMs;
		},
		remaining(): number {
			return Math.max(0, deadline - Date.now());
		},
		remainingOrFresh(): number {
			return deadline === 0 ? budgetMs : Math.max(0, deadline - Date.now());
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Every pending steer request is applied exactly once (consumeControlInbox
 * claims files atomically). Every outcome is reported on stderr as a
 * STEER_LOG_MARKER line so the parent can tell queued from handled from
 * refused — a session-level rejection (e.g. an extension command in the
 * message) is surfaced, never swallowed. Boundary-rejected payloads are logged
 * with their reason and never reach `session.steer()`. */
export async function applySteerRequests(session: RunnerSession, inboxDir: string, io: RunnerIO): Promise<number> {
	return applyLaneRequests(session, inboxDir, io, CONTROL_LANES.steer, (text) => session.steer(text));
}

/** Every pending follow-up request is applied exactly once (consumeControlInbox
 * claims files atomically, narrowed to the follow-up lane so a steer is never
 * stranded here and a follow-up is never claimed by the steer watch). Same
 * reporting contract as applySteerRequests: every outcome is one stderr
 * marker line so the parent can tell queued from handled from refused; a
 * session-level rejection is surfaced, never swallowed. followUp() only
 * QUEUES — the session's own settle loop runs the queued turns before
 * prompt() returns, and the exit drain drives agent.continue() for anything
 * still parked afterwards. */
export async function applyFollowUpRequests(session: RunnerSession, inboxDir: string, io: RunnerIO): Promise<number> {
	return applyLaneRequests(session, inboxDir, io, CONTROL_LANES["follow-up"], (text) => session.followUp(text));
}

/** One implementation for both lanes: the lane decides which directory is
 * drained, which marker the outcome lines carry, and which session method
 * applies the message. Keeping one copy means a lane can never report
 * an outcome under the other lane's marker — which would tell the parent
 * a follow-up was applied when it was steered. */
async function applyLaneRequests(
	session: RunnerSession,
	inboxDir: string,
	io: RunnerIO,
	lane: ControlLane,
	deliver: (message: string) => Promise<unknown>,
): Promise<number> {
	const { requests, rejected } = consumeControlInbox(inboxDir, [lane.kind]);
	for (const rejection of rejected) {
		io.error(lane.logLine(`rejected-${rejection.name}`, `refused: ${rejection.reason}`));
	}
	let applied = 0;
	for (const batch of planLaneBatches(requests)) {
		try {
			const disposition = await deliver(batch.message);
			applied += batch.requests.length;
			for (const request of batch.requests) {
				io.error(lane.logLine(request.id, `disposition=${disposition} :: ${firstLine(request.message)}`));
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			for (const request of batch.requests) {
				io.error(lane.logLine(request.id, `refused: ${reason}`));
			}
		}
	}
	return applied;
}

/** The exit drain: the backstop that applies and RUNS anything the steer
 * watch could not deliver before prompt() returned — a follow-up that landed
 * between the last tick and the settle, or a queued turn the settle loop left
 * parked. It is applied and RUN here via agent.continue(), the same call the
 * session's own loop uses, awaited so a failure is reported, not swallowed.
 *
 * The watch is stopped first and any in-flight pass awaited: the backstop
 * must be the ONLY consumer of the inbox. A watch tick racing it could claim
 * the same lane concurrently and apply requests out of (timestamp, id) order,
 * or let a follow-up overtake a steer that should outrank it. Each pass then
 * drains steer before follow-up (as the watch does) and loops until BOTH
 * lanes are empty AND nothing is queued — a request arriving mid-drain is
 * applied on the next pass. Only then does the run end.
 *
 * A drain that cannot make progress must never spin: if agent.continue()
 * resolves without moving the queue (or throws), the requested turn did NOT
 * run, so the run fails rather than exiting 0 over delivered-but-unapplied
 * work. MAX_QUEUE_DRAIN_PASSES bounds the pass count; the unchanged-queue
 * check catches a continue() that returns without consuming.
 *
 * A follow-up applied here is only QUEUED by session.followUp; the session's
 * own settle loop runs its turn before prompt() returns, so the final answer
 * on the wire is still the last applied turn's.
 *
 * THE DRAIN IS LOCK-FREE; THE CLOSE IS ATOMIC.
 *
 * The drain awaits agent.continue(), which runs a model turn — seconds to
 * minutes. The inbox lock breaks a holder that has held it for longer than
 * LOCK_STALE_MS (1s), so a drain inside the lock would look stale and the
 * lock would be torn down under this live holder, letting a writer into the
 * critical section. (That is exactly what an earlier implementation did: it
 * held the lock across the whole drain, and a writer arriving after 1s broke
 * it and entered the critical section while the runner was still draining.)
 *
 * So the drain runs without the lock, and the shutdown decision is made by
 * closeControlInboxIfEmpty: it re-checks the lanes and publishes the CLOSED
 * marker as one atomic step under the lock. A submit either committed before
 * that step (the re-check sees it, the close is refused, and this loop drains
 * it and tries again) or commits after (the marker is there and the submit is
 * refused). No interleaving strands an accepted request. */
async function runExitDrain(
	session: RunnerSession,
	controlInboxDir: string,
	io: RunnerIO,
	timing: CloseTiming,
	stopWatch: () => void,
	awaitDrain: () => Promise<void> | undefined,
): Promise<void> {
	stopWatch();
	await awaitDrain();
	let passes = 0;
	timing.begin();
	for (;;) {
		const steered = await applySteerRequests(session, controlInboxDir, io);
		const applied = steered + (await applyFollowUpRequests(session, controlInboxDir, io));
		const queued = session.agent.hasQueuedMessages();
		if (applied === 0 && !queued) {
			const remaining = timing.remaining();
			if (remaining === 0) {
				throw new Error(`control inbox could not be closed within ${timing.budgetMs}ms: the inbox lock stayed held by another process`);
			}
			const attemptTimeoutMs = Math.min(timing.lockTimeoutMs, remaining);
			const closed = closeControlInboxIfEmpty(controlInboxDir, attemptTimeoutMs);
			if (closed === true) break;
			if (closed === undefined) {
				const left = timing.remaining();
				if (left === 0) {
					throw new Error(`control inbox could not be closed within ${timing.budgetMs}ms: the inbox lock stayed held by another process`);
				}
				await sleep(Math.min(timing.retryMs, left));
				continue;
			}
			continue;
		}
		if (!queued) continue;
		if (++passes > MAX_QUEUE_DRAIN_PASSES) {
			throw new Error(`control drain did not finish after ${MAX_QUEUE_DRAIN_PASSES} passes; queued work was not run`);
		}
		const before = JSON.stringify(session.agent.peekQueuedMessages());
		await session.agent.continue();
		if (session.agent.hasQueuedMessages() && JSON.stringify(session.agent.peekQueuedMessages()) === before) {
			throw new Error("control drain made no progress: agent.continue() left the queue unchanged, so queued work was not run");
		}
	}
}

/** The fallback close, for a run that failed before the drain finished.
 *
 * The close marker is published under the inbox lock by closeControlInboxIfEmpty, so
 * a completed run's inbox is already closed. When the run FAILED before the
 * drain finished, the lanes may still hold an accepted request — one the
 * parent was told was queued. Closing the inbox then would strand it: the
 * request is refused by every later submit, and no drain will read it. So the
 * fallback close is conditional on the lanes actually being empty, and a
 * pending request leaves the inbox open (and its close refused) so a later
 * drain can still deliver it.
 *
 * The fallback close is bounded by what is LEFT of the close budget, not by a
 * fresh share of the whole. The drain may already have spent the budget
 * before it threw, and a fallback that waits a fresh half-budget would push
 * the total shutdown past the budget the error message promises. A deadline
 * of 0 means the close phase never began — the run failed before the drain.
 * There is no budget spent, so the fallback gets a fresh one. */
function closeInboxFallback(controlInboxDir: string, timing: CloseTiming): void {
	if (controlInboxClosed(controlInboxDir)) return;
	try {
		const remaining = timing.remainingOrFresh();
		if (remaining > 0) closeControlInboxIfEmpty(controlInboxDir, Math.min(timing.lockTimeoutMs, remaining));
	} catch {
		// Best-effort: a failed marker must never block disposal.
	}
}

function firstLine(text: string): string {
	const line = text.split("\n", 1)[0] ?? "";
	return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

export interface RunOptions {
	controlPollMs?: number;
	closeBudgetMs?: number;
}

/** Run the print-mode loop against a live runtime. Returns the process exit
 * code (0 on a completed run, 1 on failure). */
export async function runRunnerPrint(
	runtime: AgentSessionRuntime,
	prompts: string[],
	io: RunnerIO,
	controlInboxDir?: string,
	options?: RunOptions,
): Promise<number> {
	let session = runtime.session as unknown as RunnerSession;
	let unsubscribe: (() => void) | undefined;
	const timing = deriveCloseTiming(options?.closeBudgetMs ?? MAX_CLOSE_BUDGET_MS);
	const attach = async () => {
		unsubscribe?.();
		unsubscribe = await attachSession(session, runtime, io);
	};
	runtime.setRebindSession(async () => {
		session = runtime.session as unknown as RunnerSession;
		await attach();
	});
	let watch: ReturnType<typeof setInterval> | undefined;
	// The in-flight drain pass, if any. A slow session.steer/followUp
	// cannot stack overlapping consume passes (claims are atomic anyway;
	// this keeps the log ordering sane), and the exit backstop awaits it
	// so the watch and the backstop never race on the same lane.
	let drainInFlight: Promise<void> | undefined;
	const drainControl = () => {
		if (drainInFlight !== undefined) return;
		drainInFlight = (async () => {
			// Steer first: an interrupt must never wait behind a queued
			// follow-up application in the same tick.
			await applySteerRequests(session, controlInboxDir!, io);
			await applyFollowUpRequests(session, controlInboxDir!, io);
		})()
			.catch((error) => io.error(`control watch failed: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				drainInFlight = undefined;
			});
	};
	try {
		const header = session.sessionManager.getHeader();
		if (header) io.write(JSON.stringify(header));
		await attach();
		if (controlInboxDir !== undefined) {
			createControlInboxAt(controlInboxDir);
			await applySteerRequests(session, controlInboxDir, io);
			await applyFollowUpRequests(session, controlInboxDir, io);
			watch = setInterval(drainControl, options?.controlPollMs ?? STEER_WATCH_POLL_MS);
			// The watch must never be the reason the process stays alive.
			watch.unref?.();
		}
		for (const message of prompts) {
			if (!message) continue;
			await session.prompt(message);
		}
		if (controlInboxDir !== undefined) {
			await runExitDrain(
				session,
				controlInboxDir,
				io,
				timing,
				() => {
					if (watch !== undefined) {
						clearInterval(watch);
						watch = undefined;
					}
				},
				() => drainInFlight,
			);
		}
		// JSON print mode exits 0 once the prompt resolves, including when the
		// assistant ended on an error stopReason — same contract as
		// `pi --mode json -p` today (only text mode inspects stopReason).
		return 0;
	} catch (error) {
		io.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		if (watch !== undefined) clearInterval(watch);
		unsubscribe?.();
		if (controlInboxDir !== undefined) closeInboxFallback(controlInboxDir, timing);
		await runtime.dispose();
	}
}


function stdioIO(): RunnerIO {
	return {
		write: (line) => {
			process.stdout.write(`${line}\n`);
		},
		error: (line) => {
			process.stderr.write(`${line}\n`);
		},
	};
}

function reportRunnerDiagnostics(
	diagnostics: readonly { type: "info" | "warning" | "error"; message: string }[],
	io: RunnerIO,
): boolean {
	let hasError = false;
	for (const d of diagnostics) {
		if (d.type === "error") hasError = true;
		io.error(`${d.type === "error" ? "Error" : d.type === "warning" ? "Warning" : "Info"}: ${d.message}`);
	}
	return hasError;
}

export async function main(
	argv: string[],
	onRuntime?: (runtime: AgentSessionRuntime | undefined) => void,
): Promise<number> {
	const io = stdioIO();
	const cwd = process.cwd();
	const controlInboxDir = process.env.PI_AGENT_INBOX;
	if (!controlInboxDir) {
		io.error("PI_AGENT_INBOX is not set — refusing to start an unsteerable runner. Dispatch through task-orchestrator so the parent injects the control-inbox path.");
		return 1;
	}
	let plan: RunnerPlan;
	try {
		plan = buildRunnerPlan(argv, cwd);
	} catch (error) {
		io.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
	let runtime: AgentSessionRuntime;
	try {
		runtime = await createRunnerRuntime(plan);
	} catch (error) {
		io.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
	onRuntime?.(runtime);
	if (reportRunnerDiagnostics(runtime.diagnostics, io)) {
		await runtime.dispose();
		onRuntime?.(undefined);
		return 1;
	}
	const prompts = [plan.initialMessage, ...plan.messages].filter((m): m is string => typeof m === "string" && m.length > 0);
	const code = await runRunnerPrint(runtime, prompts, io, controlInboxDir);
	onRuntime?.(undefined);
	return code;
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

/** Build the SIGTERM/SIGHUP handler the runner installs at startup. The
 * first signal starts a graceful dispose and exits when it settles; a
 * second signal while that dispose is still pending forces an immediate
 * exit, so a hung dispose cannot keep the runner alive against a repeated
 * `pueue kill`. Exported so the two-signal contract is testable without
 * spawning a process. */
export function createSignalHandler(
	getDispose: () => Promise<void> | undefined,
	exit: (code: number) => void,
): (code: number) => void {
	let shuttingDown = false;
	return (code: number) => {
		if (shuttingDown) {
			exit(code);
			return;
		}
		shuttingDown = true;
		const dispose = getDispose();
		void (dispose ?? Promise.resolve()).finally(() => exit(code));
	};
}

if (isMainModule()) {
	// SIGTERM/SIGHUP get the same graceful-dispose-then-exit treatment
	// print-mode gives them, so `pueue kill` still lands cleanly. The default
	// disposition would already terminate the process; this only makes the
	// teardown deterministic (session file flushed, extensions shut down).
	// A repeated signal forces exit mid-dispose, matching print-mode.
	let runtime: AgentSessionRuntime | undefined;
	const onSignal = createSignalHandler(
		() => runtime?.dispose().catch(() => {}),
		(code) => process.exit(code),
	);
	process.on("SIGTERM", () => onSignal(143));
	if (process.platform !== "win32") {
		process.on("SIGHUP", () => onSignal(129));
	}
	void main(process.argv.slice(2), (r) => {
		runtime = r;
	}).then((code) => {
		process.exitCode = code;
	});
}
