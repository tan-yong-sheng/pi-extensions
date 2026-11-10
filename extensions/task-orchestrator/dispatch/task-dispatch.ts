// task-dispatch.ts
//
// One dispatch module behind the bg_task/subagent seam (C3, Q4 + Q8).
// Both dispatch paths — bg_task `start` (index.ts) and subagent
// `runSingleAgentBackground` (subagent.ts) — share verbatim logic:
// after/priority/delay parsing, label assembly, the noteDispatch →
// stamp → waiter → catchUp post-add sequence. Before C3
// that logic was duplicated and subagent.ts reached back into index.ts
// via dynamic `await import("../index.ts")` (the fallow-confirmed
// index.ts ↔ subagent.ts cycle). Both callers cross one dispatchTask
// interface with injected runners; Delivery/pueue specifics stay inside.
//
// Depth notes: callers learn dispatchTask + the runner types. Label
// grammar, after-gating, and the post-add delivery sequence stay inside.
// Tests drive the interface with fake runners;
// no daemon, no extension host required.

import {
	encode,
	parseAfterIds,
	parseChainParam,
	parsePriority,
	priorityArgs,
	parseDelay,
	delayArgs,
	type CompletionMode,
	type DispatchWake,
} from "../model/task-label.ts";
import { displayId } from "../model/task-state.ts";
import type { CliResult } from "../backend/pueue-process.ts";
import type { NoteDispatchEntry } from "../model/dispatch-entry.ts";
import type { ExecutionConflict } from "./execution-policy.ts";
import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { mintRunControlInbox } from "../subagents/control-inbox.ts";
import { defaultPlacementProbe, validateWorktreeSlug, worktreeBranchName } from "./worktree.ts";
import { resolveWorktreePlacement, type PlacementProbe } from "./worktree-placement.ts";

// DispatchWake lives in task-label.ts beside CompletionMode, so the wide and
// narrow unions cannot drift; re-exported here for existing importers.
export type { DispatchWake };

/** Label fields shared by both dispatch paths. `extra` carries the
 * path-specific segments (subagent agent/model/task markers); the shell
 * path passes none. */
export type DispatchLabelInput = {
	sessionId: string | undefined;
	onCompletion: DispatchWake;
	completionInstruction?: string;
	after?: string;
	chain?: string;
	tail?: boolean;
	priority?: number;
	delay?: string;
	worktree?: string;
	extra?: string[];
};

/** Loud guard for effective-foreground dispatches: ordering/wake params
 * (`after`, non-default `onCompletion`, `worktree`, `priority`,
 * `delay`, `completionInstruction`) are honored only by the background
 * path — the foreground `runSingleAgent` spawn takes no queue options. Anything listed here
 * accompanying an effective-foreground dispatch is rejected loudly
 * (isError) rather than silently dropped. Pure: takes the already-parsed
 * params slice, returns the offending names (empty = no guard trip).
 * Moved here from subagent.ts (C1): all dispatch validation lives in
 * this module next to rejectedStandaloneSilent and the validator below.
 */
export function rejectedForegroundOptions(params: {
	after?: unknown;
	onCompletion?: unknown;
	worktree?: unknown;
	priority?: unknown;
	delay?: unknown;
	completionInstruction?: unknown;
	// Accepted-but-ignored extras the guard must let through: callers pass
	// the whole params slice, so the seam tolerates non-queue keys.
	[key: string]: unknown;
}): string[] {
	const rejected: string[] = [];
	if (typeof params.after === "string" && params.after) rejected.push("after");
	if (typeof params.onCompletion === "string" && params.onCompletion !== "follow-up") rejected.push("onCompletion");
	if (typeof params.worktree === "string" && params.worktree) rejected.push("worktree");
	if (typeof params.priority === "number") rejected.push("priority");
	if (typeof params.delay === "string" && params.delay) rejected.push("delay");
	if (typeof params.completionInstruction === "string" && params.completionInstruction) rejected.push("completionInstruction");
	return rejected;
}

/** One rejection from the unified dispatch validator. `foreground-only`
 * carries the queue-only options a foreground dispatch tried to use.
 * (Standalone-silent refusal moved to planDispatch.silentError — the plan
 * is the single seam every caller crosses, so no confirmation param and
 * no execute-layer guard can bypass it.) */
export type DispatchRejection =
	| { kind: "foreground-only"; options: string[] };

/** Unified dispatch validation (C1): foreground-options guard only —
 * standalone-silent refusal lives in planDispatch.silentError (single
 * seam, no confirmation param). Pure: returns every rejection at once
 * (empty = dispatch may proceed). */
export function validateDispatchParams(
	params: {
		after?: unknown;
		onCompletion?: unknown;
		worktree?: unknown;
		priority?: unknown;
		delay?: unknown;
		// Accepted-but-ignored extras the guard must let through.
		[key: string]: unknown;
	},
	effectiveMode: "foreground" | "background",
): DispatchRejection[] {
	const rejections: DispatchRejection[] = [];
	if (effectiveMode === "foreground") {
		const dropped = rejectedForegroundOptions(params);
		if (dropped.length > 0) rejections.push({ kind: "foreground-only", options: dropped });
	}
	return rejections;
}

/** Single error-text builder for validator rejections (C1 Q4a): one
 * wording, tested once. `tone` keeps the useful per-tool context —
 * the subagent receipt names the mode resolution, the bg_task result
 * does not — without copying the shared sentences. */
export function formatDispatchRejection(
	rejections: DispatchRejection[],
	tone: "subagent" | "bg_task",
	fallbackReason?: string,
): string {
	const parts: string[] = [];
	for (const r of rejections) {
		if (r.kind === "foreground-only") {
			const many = r.options.length > 1;
			const optText = many ? "these options" : "this option";
			if (tone === "subagent" && fallbackReason) {
				parts.push(`Background dispatch fell back to foreground (${fallbackReason}) — but ${r.options.join(", ")} only take effect on background dispatches and would be silently dropped. Re-dispatch with background:true once Pueue is available, or drop ${optText}.`);
			} else if (tone === "subagent") {
				parts.push(`${r.options.join(", ")} only take effect on background dispatches — this call resolves foreground (blocking agent, no background:true). Re-dispatch with background:true or drop ${optText}.`);
			} else {
				parts.push(`${r.options.join(", ")} only take effect on background dispatches — this call runs foreground. Drop ${optText} or dispatch in background.`);
			}
		}
	}
	return parts.join(" ");
}

/** Chain-middle receipt NOTE (№5): standalone silent never queues
 * (plan refusal above), so this renders only for chain middles — the
 * sole deliberate silent shape. One composer beside
 * formatDispatchRejection; both dispatch paths call it verbatim instead
 * of branching on silent state with per-tool sentences. */
/** Chain-middle receipt NOTE: takes silent completion (not the
 * standalone flag — standalone never queues post-refusal, so gating on
 * it renders nothing). Both dispatch paths pass their effective silent
 * state; chain middles get the NOTE, everything else gets "". */
export function composeSilentNote(input: {
	silent: boolean;
	tool: "bg_task" | "subagent";
	taskId: string;
}): string {
	if (!input.silent) return "";
	const noun = input.tool === "subagent" ? "agent" : "task";
	return ` NOTE: onCompletion=silent chain middle — this ${noun} will NEVER wake you. Poll it manually only if you need its output before the tail (bg_task action=status id=${input.taskId}).`;
}

/** Dispatch-guard decision (№2): one owner for the validate → format →
 * refuse triple copy-pasted across 4 call sites. Accepts the raw params
 * plus the resolved mode and tone; returns the refusal text, or undefined
 * when dispatch may proceed. The tone/mode table lives inside — callers
 * learn one function instead of re-deciding projection per site. */
export function guardDispatch(input: {
	params: {
		after?: unknown;
		onCompletion?: unknown;
		worktree?: unknown;
		priority?: unknown;
		delay?: unknown;
		[key: string]: unknown;
	};
	mode: "foreground" | "background";
	tone: "subagent" | "bg_task";
	fallbackReason?: string;
}): string | undefined {
	const rejections = validateDispatchParams(input.params, input.mode);
	if (rejections.length === 0) return undefined;
	return formatDispatchRejection(rejections, input.tone, input.fallbackReason);
}

/** Resolved dispatch plan: everything the runners need, computed pure. */
/** U6: the resolved worktree dir for the holder check, or undefined
 * when no block applies (selector omitted, or an absolute path — the
 * caller's own cwd stays uncapped as today; ephemeral trees are single
 * holder by construction via the U4b claim). */
/** U4b-reorder: rewrite --working-directory in pueue add args to the
 * pre-created ephemeral tree dir. Pure function (tested); the caller
 * guarantees the flag exists exactly once (planDispatch always emits
 * it). No silent fallback — absence throws rather than running the task
 * in the session cwd. */
export function withWorkingDirectory(addArgs: string[], dir: string): string[] {
	const idx = addArgs.indexOf("--working-directory");
	if (idx < 0 || idx + 1 >= addArgs.length) {
		throw new Error("withWorkingDirectory: --working-directory flag missing from add args (refusing to run unisolated)");
	}
	const next = addArgs.slice();
	next[idx + 1] = dir;
	return next;
}

/** U4b stashed-shape: insert `--stashed` right after `add` (never append:
 * plan.addArgs ends with `-- <command>`, so a trailing flag would leak into
 * the task's own argv). Pure function, tested. */
export function withStashed(addArgs: string[]): string[] {
	if (addArgs[0] !== "add") {
		throw new Error("withStashed: expected add args starting with \"add\" (refusing to run unisolated)");
	}
	return ["add", "--stashed", ...addArgs.slice(1)];
}

export function effectiveWorktreeDirForBlock(plan: Pick<DispatchPlan, "worktreeError"> & { worktreeDir?: string }): string | undefined {
	if (plan.worktreeError !== undefined) return undefined;
	return plan.worktreeDir;
}

export type DispatchPlan = {
	afterList: number[];
	// chains++: kept as compat shape (always undefined for new plans;
	// legacy blobs/labels may still carry them via decode-tolerant reads).
	chainId: string | undefined;
	isTail: boolean;
	effectiveOnCompletion: CompletionMode;
	suppressedNote: string;
	label: string;
	delayExpr: string | undefined;
	worktreeError: string | undefined;
	silentError: string | undefined;
	worktreeDir: string | undefined;
	addArgs: string[];
};

export type DispatchArgsInput = {
	command: string;
	groupName: string;
	workingDirectory: string;
	priority?: number;
};

/** U1 (Phase 1): validated-path selector. Parses `worktree:<path>` into an
 * absolute directory or a loud failure. create/resume/GC are Phase 2;
 * this unit only answers "where" — never creates anything. */
export type WorktreeSelector =
	| { ok: true; directory: string }
	// `refused` marks a deliberate ladder refusal (volatile repo, unwritable root
	// with no home). The plan tolerates `ok:false` for a named tree whose dir does
	// not exist yet, so without this flag that tolerance would also swallow a real
	// refusal and report the wrong cause.
	| { ok: false; error: string; refused?: true };

/** U2 (Phase 2a, R10-named): route a selector to a directory. Absolute
 * paths keep the U1 validated-path behavior; bare names resolve a named
 * worktree synchronously against the canonical root (`team:` reserved as
 * a documented no-op). Creation itself is async and lives in worktree.ts;
 * this only answers "where would it live" for planning. */
export function resolveWorktreeSelector(
	value: unknown,
	sessionCwd: string,
	probe: (dir: string) => { canonical: string; isDir: boolean; inGitRepo: boolean } | null,
	placementProbe: PlacementProbe = defaultPlacementProbe(),
	explicitDir: string | null = null,
): WorktreeSelector {
	if (typeof value === "string") {
		const trimmed = value.trim().replace(/;/g, ",");
		if (trimmed && !trimmed.startsWith("/")) {
			if (trimmed === "ephemeral" || trimmed.startsWith("ephemeral:")) {
				// U4b: ephemeral defers to the lifecycle hooks — plan-time
				// gate lives in planDispatch (hooks present?), not here.
				return { ok: true, directory: "" };
			}
			if (trimmed === "team" || trimmed.startsWith("team:")) {
				return { ok: false, error: "worktree:team:<name> is reserved for future team mode (documented no-op)." };
			}
			const slugError = validateWorktreeSlug(trimmed);
		if (slugError !== undefined) return { ok: false, error: slugError };
			const seen = probe(sessionCwd);
			if (seen === null || !seen.inGitRepo) {
				// `refused` too: this is a deliberate refusal, not "the dir does not
				// exist yet", so the named-selector tolerance in planDispatch must not
				// swallow it and report a holder conflict instead.
				return {
					ok: false,
					error: "worktree:<name> needs a git repository session cwd to anchor the canonical root.",
					refused: true,
				};
			}
			// Same ladder as the ephemeral path: a named selector must land where a
			// lifecycle-created tree would, or the two consumers fragment the
			// convention this standard exists to fix (issue #34). A refusal is
			// reported like every other planning failure, never thrown.
			const placement = resolveWorktreePlacement({
				root: seen.canonical,
				explicitDir: explicitDir,
				probe: placementProbe,
				// Planning answers "where would this go"; it must not create a directory
				// or write a marker under $HOME to find out. The claim does that.
				preview: true,
			});
			if (!placement.ok) return { ok: false, error: placement.reason, refused: true };
			return { ok: true, directory: join(placement.placement.dir, trimmed.replaceAll("/", "+")) };
		}
	}
	return resolveWorktreePathSelector(value, probe);
}

export function resolveWorktreePathSelector(
	value: unknown,
	probe: (dir: string) => { canonical: string; isDir: boolean; inGitRepo: boolean } | null,
): WorktreeSelector {
	if (value === undefined) return { ok: true, directory: "" };
	if (typeof value !== "string") return { ok: false, error: "worktree must be a string path." };
	const trimmed = value.trim().replace(/;/g, ",");
	if (!trimmed) return { ok: true, directory: "" };
	if (trimmed.includes("\0")) return { ok: false, error: "worktree path contains NUL." };
	// Phase 1 accepts absolute paths only (named/ephemeral selectors are Phase 2).
	if (!trimmed.startsWith("/")) {
		return { ok: false, error: `worktree must be an absolute path (got ${JSON.stringify(trimmed.slice(0, 80))}).` };
	}
	const seen = probe(trimmed);
	if (seen === null) {
		return { ok: false, error: `worktree does not exist: ${JSON.stringify(trimmed.slice(0, 80))}.` };
	}
	if (seen.canonical !== trimmed) {
		return { ok: false, error: `worktree must already be canonical (no symlink/.. segments): ${JSON.stringify(trimmed.slice(0, 80))}.` };
	}
	if (!seen.isDir) {
		return { ok: false, error: `worktree is not a directory: ${JSON.stringify(trimmed.slice(0, 80))}.` };
	}
	if (!seen.inGitRepo) {
		return { ok: false, error: `worktree is not inside a git repository: ${JSON.stringify(trimmed.slice(0, 80))}.` };
	}
	return { ok: true, directory: seen.canonical };
}

/** Injected runners (Q8): pueue add, group-run wrapper, delivery hooks.
 * Prod wires the real daemon + Delivery; tests inject scripts. */
export type DispatchListedTask = {
	id: number;
	command?: unknown;
	original_command?: unknown;
	status?: unknown;
	path?: unknown;
};

/** U6 (Phase 2c, R6): holder-block input. `directory` is the resolved
 * worktree dir (empty = no worktree, skip); `afterList` carries the
 * dispatch's own after-deps so after-gated successors of the current
 * holder pass (dep-aware exemption — pure running-only would false-block
 * upfront chains dispatched while the predecessor still runs). */
export type HolderCheckInput = {
	directory: string;
	afterList: number[];
};

export type EphemeralClaim = {
	slug: string;
	path: string;
	branch: string;
	taskId: number;
	baseSha: string | undefined;
};

export type DispatchRunners = {
	pueueAdd: (addArgs: string[], signal?: AbortSignal) => Promise<CliResult>;
	/** Start a Stashed task (ephemeral only). Separate from pueueAdd so a
	 * `start` call can never be mistaken for an add (tests assert the
	 * split; prod wires `pueue start <id>`). Absent → ephemeral start
	 * fails loud instead of running unisolated. */
	pueueStart?: (taskId: number, signal?: AbortSignal) => Promise<CliResult>;
	/** Inject one env var into a not-yet-started task (`pueue env set`).
	 * Used by the control-channel dispatch (#98) to hand the runner its
	 * PI_AGENT_INBOX path while the task is still Stashed. Optional like
	 * pueueStart: a dispatch that needs it fails loud when it is absent. */
	pueueEnvSet?: (taskId: number, key: string, value: string, signal?: AbortSignal) => Promise<CliResult>;
	/** Remove a Stashed task by id (OCR review, high): post-add failures
	 * (create/start) must not strand the Stashed task — the id is known,
	 * so remove it. Absent → legacy loud error (manual cleanup). Best
	 * effort: remove failure is reported, never thrown (the original
	 * error is the one that matters). */
	pueueRemove?: (taskId: number, signal?: AbortSignal) => Promise<CliResult>;
	groupRun: <T>(groupName: string, operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
	/** U4b (ephemeral creation, stashed-shape): `claim` runs INSIDE the
	 * group lock and reserves the placeholder row (fast, registry-only,
	 * no git), returning the pre-created tree dir. `create` runs OUTSIDE
	 * the lock and adds that dir to git (slow git allowed — the task is
	 * Stashed so nothing can start). `remove` deletes a pre-created dir
	 * on any failure path (rollback). `settle` runs after the start, only
	 * renaming the record to `pi-agent-<id>` (+ taskId stamp). All four
	 * are optional — runners without worktree support omit them and
	 * ephemeral selectors fail loud at plan time. */
	claimEphemeral?: (slug: string, path: string, branch: string) => Promise<{ claimed: true; path: string; resumed?: boolean } | { claimed: false }>;
	createEphemeral?: (slug: string, path: string, branch: string, signal?: AbortSignal) => Promise<{ ok: true; baseSha?: string } | { ok: false; error: string }>;
	removeEphemeral?: (slug: string, path: string) => Promise<void>;
	settleEphemeral?: (slug: string, kept: { path: string; branch: string; taskId: number; baseSha?: string } | undefined, rollbackPath?: string) => void;
	listSessionTasks: (sessionId: string | undefined, groupNames: readonly string[], signal?: AbortSignal) => Promise<DispatchListedTask[]>;
	findDuplicate: (command: string) => ExecutionConflict | undefined;
	findHolderConflict: (input: HolderCheckInput, live: DispatchListedTask[]) => { taskId: number } | undefined;
	syncPolicy: (tasks: DispatchListedTask[]) => void;
	markQueued: (sessionId: string, numericId: number) => void;
	noteDispatched: () => void;
	noteDispatch: (
		sessionId: string | undefined,
		numericId: number,
		entry: NoteDispatchEntry,
	) => void;
	/** Drop a dispatch record persisted by noteDispatch. Needed because
	 * the record is now written BEFORE the task starts (C1): if the start
	 * then fails, the rollback removes the task and its inbox, and the
	 * record must go with them — otherwise the blob outlives the task it
	 * describes and later vanish-notes a task that never ran. Absent →
	 * the record stays (the pre-C1 behavior: a stale blob that vanishes
	 * loudly, which is noisy but not wrong). */
	removeDispatch?: (numericId: number) => void;
	stampCreatedAt: (groupName: string, numericId: number) => void;
	spawnWaiter: (sessionId: string | undefined, numericId: number) => void;
	catchUp: (sessionId: string | undefined) => void;
	refreshFooter: () => void;
};

export type DispatchOutcome =
	| { ok: false; duplicateReason: string }
	| { ok: true; numericId: number; plan: DispatchPlan; ephemeral?: EphemeralClaim };

/** Pure plan: chain-mint, label assembly, add-args. No I/O. */
/** N1: classify the worktree selector for the stashed-shape lifecycle.
 * `ephemeral` → per-task tree under a minted pending slug (renamed to
 * `pi-agent-<id>` at settle). A bare `name` (validated slug, not a path,
 * not `team:`) → persistent named tree under its STABLE slug (no rename).
 * Absolute paths / omitted / team: → undefined (no lifecycle; absolute
 * paths run as today, team: fails loud elsewhere). */
export type WorktreeKind =
	| { kind: "ephemeral"; pendingSlug: string }
	| { kind: "named"; slug: string };

export function worktreeKindFor(value: unknown): WorktreeKind | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim().replace(/;/g, ",");
	if (trimmed === "ephemeral" || trimmed.startsWith("ephemeral:")) {
		return { kind: "ephemeral", pendingSlug: `ephemeral-pending-${Date.now().toString(36)}` };
	}
	if (trimmed && !trimmed.startsWith("/") && trimmed !== "team" && !trimmed.startsWith("team:")) {
		// Bare name — slug validity is enforced by resolveWorktreeSelector
		// (plan-time refuse) and claimNamedDir (fail-closed); no throw here.
		return { kind: "named", slug: trimmed };
	}
	return undefined;
}

export function planDispatch(
	input: DispatchLabelInput,
	args: DispatchArgsInput,
	onCompletionDefault: CompletionMode = "follow-up",
	probe: (dir: string) => { canonical: string; isDir: boolean; inGitRepo: boolean } | null = defaultWorktreeProbe,
	runnersForCreate?: Pick<DispatchRunners, "claimEphemeral" | "createEphemeral" | "removeEphemeral" | "settleEphemeral">,
	// The `worktree.dir` override, already read by the caller. `planDispatch` is
	// synchronous and has no git runner, so it cannot run `git config` itself.
	// Passing the value in keeps the planned path equal to the claimed path when an
	// override is configured; without it the plan predicts `.worktrees/<slug>` while
	// the claim writes `<override>/<slug>`.
	//
	// `dispatchTask` does not read the override before planning, so when
	// `worktree.dir` is set the plan-time `wt.directory` is a prediction. It stays a
	// preview: `dispatchTask` rewrites `--working-directory` from the claimed dir
	// before the add, and the named holder check also uses the claimed path, so the
	// predicted dir never decides where a task runs or what it collides with.
	//
	// The parameter exists for callers that HAVE already read the override, and so
	// the signature states the dependency. Closing the gap properly means giving this
	// module a git runner — a larger change than the preview is worth.
	explicitWorktreeDir: string | null = null,
): DispatchPlan {
	const afterList = parseAfterIds(input.after);
	// chains++ (Step 1): no mint/join. `chain` still parses (migration
	// error for stale callers); `tail` is accepted-and-ignored so old
	// call sites keep typechecking while the marker carries no semantics —
	// the waking link is simply the last `follow-up` link. Silence is
	// explicit per link (no KTD2 forcing): middle links pass silent.
	parseChainParam(input.chain);
	const chainId: string | undefined = undefined;
	const isTail = false;
	const effectiveOnCompletion = input.onCompletion ?? onCompletionDefault;
	const suppressedNote = "";
	// Standalone-silent guardrail: silent is legitimate for chain middles
	// (after-gated) and long-runners the caller never wants woken for —
	// but a silent task with no deps is unrecoverable without manual
	// polling, and the LLM tends to reach for it. Flag it here (single
	// seam, both tools) so the receipt can carry the cost visibly.
	const isStandaloneSilent = effectiveOnCompletion === "silent" && afterList.length === 0;
	// Chain-only silent (strict): standalone `silent` (no after: deps) is a
	// plan error, not a guard opt-out — planDispatch is the single seam
	// every caller crosses (dispatchTask refuses on plan error below), so
	// no execute layer, direct caller, or raw label can bypass it. There is
	// no confirmation param: the only question is afterList.length.
	const silentPlanError = isStandaloneSilent
		? `onCompletion "silent" requires after: deps (chain middle) — standalone silent never wakes and is refused. Re-dispatch with onCompletion:"follow-up" to be woken.`
		: undefined;
	// №4: label assembly crosses the codec seam once — planDispatch builds
	// the record, encode owns sanitize/caps/delimiters. No hand-rolled
	// note:/chain: strings beside the codec (grammar leaked across the
	// seam, readers held both files). `extra` stays a caller escape hatch
	// for path-specific segments the codec has no typed field for.
	const label = encode({
		sessionId: input.sessionId,
		completion: effectiveOnCompletion,
		completionInstruction: input.completionInstruction,
		chainAfter: afterList.length > 0 ? afterList : undefined,
	}) ?? `pi-session:${input.sessionId};completion:${effectiveOnCompletion}`;
	const fullLabel = [label, ...(input.extra ?? []).filter((part) => part)].join(";");
	const delayExpr = parseDelay(input.delay);
	const wt = resolveWorktreeSelector(input.worktree, args.workingDirectory, probe, undefined, explicitWorktreeDir);
	const kind = worktreeKindFor(input.worktree);
	// N1: BOTH ephemeral and named need creation (named create-or-resume).
	// The plan-time `wt.directory` for named is only the predicted path
	// (the tree may not exist yet) — dispatchTask claims/creates it, and
	// the --working-directory rewrite points at the claimed dir. A named
	// dir that already exists resolves normally (resume).
	const worktreeNeedsCreate = kind !== undefined && input.worktree !== undefined;
	const hooksPresent = runnersForCreate !== undefined && (
		runnersForCreate.claimEphemeral !== undefined ||
		runnersForCreate.createEphemeral !== undefined ||
		runnersForCreate.removeEphemeral !== undefined ||
		runnersForCreate.settleEphemeral !== undefined
	);
	const worktreeRunnerMissing = worktreeNeedsCreate && !hooksPresent;
	// OCR R2-A (HIGH security, true positive): the named exception must not
	// swallow slug validation — `../foo` must still refuse at plan time.
	// Tolerate ONLY the missing-dir-yet case: selector valid (wt.ok) OR
	// (named + lifecycle present + slug itself valid). claimNamedDir's
	// occupied-check + validateWorktreeSlug-backed path derivation remain
	// the second gate at claim time.
	const namedSlugValid = kind?.kind === "named" && validateWorktreeSlug(kind.slug) === undefined;
	const worktreeError = worktreeRunnerMissing
		? `worktree:${typeof input.worktree === "string" ? input.worktree : "ephemeral"} needs the worktree lifecycle (runners missing).`
		// A deliberate refusal is never tolerated, even for a named selector: the
		// missing-dir exception exists for a tree that has not been created yet, not
		// for a placement the ladder has ruled out.
		: !wt.ok && !(kind?.kind === "named" && namedSlugValid && wt.refused !== true)
			? wt.error
			: undefined;
	// U4b-reorder: the plan-time tree dir for ephemeral is UNKNOWN (the
	// tree is created at dispatch, after planning). plan.addArgs carries
	// the session cwd as a placeholder; dispatchTask rewrites
	// --working-directory to the real tree dir before the add. The
	// rewrite is explicit and tested — never silently run unisolated.
	const effectiveWorkingDirectory = wt.ok && wt.directory ? wt.directory : args.workingDirectory;
	// U6: any resolved worktree dir participates in the holder block
	// (named today; ephemeral re-roots onto its real dir at settle).
	// Omitted selectors stay uncapped (session cwd as today).
	const worktreeDir = wt.ok && wt.directory ? wt.directory : undefined;
	const addArgs = [
		"add", "--print-task-id", "--group", args.groupName, "--working-directory", effectiveWorkingDirectory,
		...(afterList.length > 0 ? ["--after", ...afterList.map(String)] : []),
		...priorityArgs(parsePriority(input.priority)),
		...delayArgs(delayExpr),
		...(fullLabel ? ["--label", fullLabel] : []), "--", args.command,
	];
	return { afterList, chainId, isTail, effectiveOnCompletion, suppressedNote, label: fullLabel, delayExpr, worktreeError, silentError: silentPlanError, worktreeDir, addArgs };
}

/** Default Phase 1 probe: realpath-canonicalize, stat, and walk up for
 * `.git`. Pure fs reads; no subprocess, no side effects. */
export function defaultWorktreeProbe(dir: string): { canonical: string; isDir: boolean; inGitRepo: boolean } | null {
	let canonical: string;
	try {
		canonical = realpathSync(dir);
	} catch {
		return null;
	}
	let isDir = false;
	try {
		isDir = statSync(canonical).isDirectory();
	} catch {
		return null;
	}
	let cursor: string | null = canonical;
	let inGitRepo = false;
	while (cursor !== null) {
		try {
			if (existsSync(`${cursor}/.git`)) {
				inGitRepo = true;
				break;
			}
		} catch {
			break;
		}
		const parent = dirname(cursor);
		cursor = parent === cursor ? null : parent;
	}
	return { canonical, isDir, inGitRepo };
}



/** The four outcomes of the in-lock add step, discriminated by `in`.
 *
 * Spelled out rather than derived with
 * `Awaited<ReturnType<typeof runners.groupRun>>`: `groupRun` is generic, and
 * ReturnType instantiates its type parameter as `unknown`, which erased the
 * whole union and left every `add.refused` / `add.added` read untyped. */
type DispatchAddOutcome =
	| { refused: string }
	| { raced: ExecutionConflict }
	| { held: { taskId: number } }
	| { added: CliResult };

/**
 * Shared dispatch: in-lock duplicate close, pueue add, delivery post-add
 * sequence (markQueued → noteDispatched → noteDispatch → stamp →
 * waiter → footer → catchUp). Returns the numeric id or a duplicate.
 * Pure except through the injected runners.
 */
export async function dispatchTask(
	command: string,
	sessionId: string | undefined,
	groupNames: readonly string[],
	workingDirectory: string,
	runners: DispatchRunners,
	labelInput: DispatchLabelInput,
	extra: {
		priority?: number;
		duplicateReason: (conflict: ExecutionConflict) => string;
		commandPreview?: string;
		subagentAgent?: string;
		// #98: mint a per-run control inbox, inject PI_AGENT_INBOX while the
		// task is Stashed, and record the path on the dispatch blob. Only the
		// subagent path sets this — shell tasks have no model turn to steer.
		controlInbox?: boolean;
		signal?: AbortSignal;
	},
): Promise<DispatchOutcome> {
	const groupName = groupNames[0]!;
	const plan = planDispatch(
		{ ...labelInput, priority: extra.priority ?? labelInput.priority },
		{ command, groupName, workingDirectory },
		"follow-up",
		undefined,
		runners.claimEphemeral !== undefined || runners.createEphemeral !== undefined || runners.removeEphemeral !== undefined || runners.settleEphemeral !== undefined
			? {
					claimEphemeral: runners.claimEphemeral,
					createEphemeral: runners.createEphemeral,
					removeEphemeral: runners.removeEphemeral,
					settleEphemeral: runners.settleEphemeral,
				}
			: undefined,
	);
	// U1 (Phase 1): a failed worktree selector fails the dispatch loudly —
	// the task is never queued and no partial state is adopted.
	if (plan.worktreeError !== undefined) {
		return { ok: false, duplicateReason: `bg_task refused: ${plan.worktreeError}` };
	}
	// Chain-only silent enforcement: the plan error refuses standalone
	// silent for EVERY caller (execute layers, direct dispatchTask users,
	// tests) — no confirmation param exists to bypass it.
	if (plan.silentError !== undefined) {
		return { ok: false, duplicateReason: `bg_task refused: ${plan.silentError}` };
	}
	// #98: only the subagent path asks for a run inbox — a shell task has no
	// model turn to steer, so minting one would be dead weight.
	const wantsInbox = extra.controlInbox === true;
	// U4b (ephemeral creation, stashed-shape): pueue pins
	// --working-directory at spawn, so the task MUST be Stashed while
	// slow git runs, then started explicitly. Full order: claim (lock,
	// reserves placeholder + returns tree dir; the dir is mkdir'd before
	// pueue ever sees it) → add --stashed (lock) → create (slow, no lock,
	// task Stashed so nothing starts) → start → settle or rollback. The
	// numeric id is known right after the add, so settle renames the
	// record to pi-agent-<id> (+ taskId stamp); the TREE DIR stays under
	// the provisional name (dirs are never moved). Rollback on every
	// failure path removes the placeholder AND the pre-created tree
	// (never run unisolated, never leak a tree).
	// N1: stashed-shape covers ephemeral AND named. Ephemeral mints a
	// pending slug (renamed to pi-agent-<id> at settle); named reuses its
	// stable slug (claim adopts the existing row = resume). Both claim
	// INSIDE the lock (fast, registry-only + mkdir, no git), create OUTSIDE
	// (slow git, task Stashed), settle after start. Rollback on every
	// failure path (never run unisolated, never leak a tree).
	const worktreeKind = worktreeKindFor(labelInput.worktree);
	const ephemeral = worktreeKind?.kind === "ephemeral" ? { pendingSlug: worktreeKind.pendingSlug } : undefined;
	const named = worktreeKind?.kind === "named" ? { slug: worktreeKind.slug } : undefined;
	const managed = ephemeral !== undefined || named !== undefined;
	const claimSlug = ephemeral?.pendingSlug ?? named?.slug;
	let pendingEphemeral: { path: string; resumed: boolean } | undefined;
	if (managed) {
		if (!runners.claimEphemeral || !runners.createEphemeral || !runners.removeEphemeral) {
			return { ok: false, duplicateReason: `bg_task refused: worktree:${ephemeral !== undefined ? "ephemeral" : named!.slug} needs the worktree lifecycle (runners missing).` };
		}
		// Claim INSIDE the lock (fast, registry-only + mkdir, no git):
		// reserves the placeholder row and returns the tree dir. Named
		// resume adopts the existing row (claimNamedDir) instead of
		// denying — the holder block below is the concurrency control.
		const claimed = await runners.groupRun(groupName, async () =>
			runners.claimEphemeral!(claimSlug!, "", ""),
		extra.signal,
		);
		if (!claimed.claimed) {
			runners.settleEphemeral?.(claimSlug!, undefined);
			return { ok: false, duplicateReason: `bg_task refused: worktree claim denied for ${claimSlug} (concurrent holder).` };
		}
		// OCR review (high, true positive): a resumed named tree predates
		// this dispatch — rollback must drop only rows WE created and must
		// never rm -rf the adopted dir/branch. `resumed` rides the claim.
		pendingEphemeral = { path: claimed.path, resumed: claimed.claimed && (claimed as { resumed?: boolean }).resumed === true };
	}


	// Rollback helper: drop the placeholder row AND the claimed dir
	// (mkdir'd at claim, maybe git-filled by now — removeEphemeral covers
	// both). Every pre-start failure path funnels through here.
	// OCR review (high): on a RESUMED named tree the dir/branch predate us
	// — drop only the row if WE wrote it (fresh claim adopted nothing, so
	// settle-by-path removes exactly our row) and never rmdir.
	// OCR review (high, pre-existing U4b gap): post-add failures strand the
	// Stashed task (add succeeded, start never ran). The numeric id is known
	// here, so remove it — never leave user-facing cleanup as the only path.
	// #98: the minted inbox path, set once the numeric id exists (post-add).
	// removeStranded drops it on every post-add failure path so a rolled-back
	// dispatch leaves no inbox behind; it stays undefined for shell tasks.
	let controlInboxDir: string | undefined;
	const dropControlInbox = () => {
		if (controlInboxDir === undefined) return;
		try {
			rmSync(controlInboxDir, { recursive: true, force: true });
		} catch {
			// Inert leftover in the volatile tmp root; never mask the real error.
		}
		controlInboxDir = undefined;
	};
	const removeStranded = async (numericId: number): Promise<string> => {
		dropControlInbox();
		// The dispatch record (with controlInbox) may already be persisted
		// by the pre-start noteDispatch. It describes a task that this
		// rollback is about to remove, so it goes with it — a surviving
		// blob would later vanish-note a task that never ran.
		runners.removeDispatch?.(numericId);
		if (!runners.pueueRemove) return " (task pueue:" + numericId + " left Stashed — start it manually or remove it)";
		try {
			const removed = await runners.pueueRemove(numericId, extra.signal);
			if (removed.code !== 0) {
				const detail = (removed.stderr || removed.stdout).trim() || "unknown Pueue error";
				return ` (task pueue:${numericId} left Stashed — remove failed: ${detail})`;
			}
			return ` (stranded Stashed task pueue:${numericId} removed)`;
		} catch (error) {
			return ` (task pueue:${numericId} left Stashed — remove threw: ${error instanceof Error ? error.message : String(error)})`;
		}
	};
	const rollbackEphemeral = async () => {
		if (!managed || claimSlug === undefined) return;
		// Resumed rows predate us — leave the row AND the tree (the
		// adopted registration must survive our failure; the next
		// dispatch re-adopts it instead of hitting occupied-but-
		// unregistered).
		if (pendingEphemeral?.resumed) return;
		if (pendingEphemeral !== undefined && runners.removeEphemeral) {
			await runners.removeEphemeral(claimSlug, pendingEphemeral.path);
		}
		runners.settleEphemeral?.(claimSlug, undefined, pendingEphemeral?.path);
	};
	// In-lock duplicate close (the `tool_call` hook→`pueue add` race):
	// the same live-daemon check runs atomically with the add inside
	// the group lock, so two same-text submits cannot both pass.
	// OCR review (medium, true positive): a throw INSIDE this lock (abort
	// while waiting, daemon/list failure) skips rollbackEphemeral below
	// and leaks the claimed row + dir. Catch, roll back, rethrow.
	let liveSnapshot: DispatchListedTask[] = [];
	let add: DispatchAddOutcome;
	try {
		add = await runners.groupRun(groupName, async () => {
			try {
				const live = await runners.listSessionTasks(sessionId, groupNames, extra.signal);
				runners.syncPolicy(live);
				liveSnapshot = live;
			} catch {
				// Daemon read failed: fall back to the memory map below.
				liveSnapshot = [];
			}
		const raced = runners.findDuplicate(command);
		if (raced) {
			// Resumed rows predate us — a duplicate submit must not
			// unregister the adopted tree.
			if (managed && claimSlug !== undefined && !pendingEphemeral?.resumed) runners.settleEphemeral?.(claimSlug, undefined, pendingEphemeral?.path);
			return { raced } as const;
		}
		// U4b-reorder: swap the placeholder --working-directory for the
		// REAL pre-created tree dir before the add. N1: named trees KEEP
		// the U6 holder check (shared dir across dispatches — the claim
		// adopts, so it can't be the concurrency control); ephemeral trees
		// skip it (single holder by construction via the pending claim).
		// U6 (Phase 2c, R6): holder block inside the same lock — a second
		// concurrent dispatch against one named tree is refused. Dep-aware:
		// after-gated successors of the current holder pass (pure
		// running-only would false-block upfront chains dispatched while
		// the predecessor still runs). Queued/stashed holders never block
		// (grill Q7). Omitted/absolute-path selectors skip (directory ""
		// or a non-worktree dir is the caller's own cwd, uncapped as today).
		if (named !== undefined && plan.worktreeError === undefined && pendingEphemeral !== undefined) {
			const holder = runners.findHolderConflict({
				directory: pendingEphemeral.path,
				afterList: plan.afterList,
			}, liveSnapshot);
			if (holder) {
				// Resumed rows predate us — leave the row AND the tree.
				if (claimSlug !== undefined && !pendingEphemeral.resumed) runners.settleEphemeral?.(claimSlug, undefined, pendingEphemeral?.path);
				return { held: holder } as const;
			}
		}
		if (ephemeral === undefined && named === undefined && plan.worktreeError === undefined && effectiveWorktreeDirForBlock(plan) !== undefined) {
			const holder = runners.findHolderConflict({
				directory: effectiveWorktreeDirForBlock(plan)!,
				afterList: plan.afterList,
			}, liveSnapshot);
			if (holder) return { held: holder } as const;
		}
		// Ephemeral adds ride Stashed: the tree does not exist yet, so
		// nothing may spawn. The --working-directory rewrite points at
		// the claimed (mkdir'd, not yet git) dir; create fills it in
		// after the add, start releases the task.
		// Delay + ephemeral are mutually exclusive for now: a delayed
		// task would sit Stashed past its date expression, and `start`
		// releases it immediately (killing the delay). Fail loud rather
		// than silently dropping the user's delay.
		if (managed && plan.delayExpr !== undefined) {
			if (pendingEphemeral !== undefined && !pendingEphemeral.resumed && runners.removeEphemeral && claimSlug !== undefined) {
				await runners.removeEphemeral(claimSlug, pendingEphemeral.path);
			}
			if (claimSlug !== undefined && !pendingEphemeral?.resumed) runners.settleEphemeral?.(claimSlug, undefined, pendingEphemeral?.path);
			const what = ephemeral !== undefined ? "worktree:ephemeral" : `worktree:${named!.slug}`;
			return { refused: `bg_task refused: ${what} cannot be combined with delay: (start would release the delayed task immediately).` } as const;
		}
		// `managed` and the claimed tree are assigned together in the claim
		// block above, so the pairing is an invariant, not a coincidence.
		// Narrow it instead of re-testing it: the old guard read
		// `managed && pendingEphemeral`, which implied a managed dispatch
		// could fall through to bare addArgs and queue the task in the
		// session cwd — the exact outcome withWorkingDirectory refuses to
		// allow. Unreachable today; this makes it loud if that ever changes.
		const claimedTree = managed ? pendingEphemeral : undefined;
		if (managed && claimedTree === undefined) {
			throw new Error(
				"bg_task internal: managed dispatch reached add without a claimed worktree (refusing to run unisolated)",
			);
		}
		// Inbox dispatches ride the same Stashed window as worktree ones:
		// the numeric id exists while the task cannot yet spawn, which is
		// the only moment PI_AGENT_INBOX can be injected (#98).
		let addArgs = plan.addArgs;
		if (claimedTree) addArgs = withWorkingDirectory(addArgs, claimedTree.path);
		if (claimedTree || wantsInbox) addArgs = withStashed(addArgs);
		return { added: await runners.pueueAdd(addArgs, extra.signal) } as const;
	}, extra.signal);
	} catch (error) {
		await rollbackEphemeral();
		throw error;
	}
	if ("refused" in add) {
		return { ok: false, duplicateReason: add.refused };
	}
	if ("raced" in add) {
		await rollbackEphemeral();
		return { ok: false, duplicateReason: extra.duplicateReason(add.raced) };
	}
	if ("held" in add) {
		await rollbackEphemeral();
		return { ok: false, duplicateReason: `bg_task refused: worktree is held by running pueue:${add.held.taskId} (concurrent holders of one named tree are blocked; sequential reuse via after: stays allowed).` };
	}
	if (add.added.code !== 0) {
		await rollbackEphemeral();
		const detail = (add.added.stderr || add.added.stdout).trim() || "unknown Pueue error";
		throw new Error(`pueue add failed (exit ${add.added.code}): ${detail}`);
	}
	const match = add.added.stdout.match(/\d+/);
	if (!match) {
		await rollbackEphemeral();
		throw new Error(`pueue add returned no task id: ${add.added.stdout.trim()}`);
	}
	const numericId = Number(match[0]);
	// #98: mint the per-run control inbox and inject its path while the task
	// is still Stashed. The runner refuses to start without PI_AGENT_INBOX,
	// so a failed injection rolls the whole dispatch back — an unsteerable
	// child running silently is worse than a visible dispatch failure.
	// Cost: this `pueue env set` is one extra daemon round-trip per subagent
	// dispatch, taken inside the existing Stashed window (spec "A known
	// cost"); shell dispatches never pay it (wantsInbox is false).
	if (wantsInbox) {
		let minted: string;
		try {
			const sessionHash = createHash("sha256").update(sessionId ?? "").digest("hex").slice(0, 12);
			minted = mintRunControlInbox(`agent-${sessionHash}-${numericId}`);
		} catch (error) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			const detail = error instanceof Error ? error.message : String(error);
			return { ok: false, duplicateReason: `bg_task refused: control inbox mint failed for pueue:${numericId}: ${detail}${tail}` };
		}
		controlInboxDir = minted;
		let injected: CliResult;
		try {
			injected = runners.pueueEnvSet === undefined
				? { code: 1, stdout: "", stderr: "pueueEnvSet runner is not wired" }
				: await runners.pueueEnvSet(numericId, "PI_AGENT_INBOX", controlInboxDir, extra.signal);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			return { ok: false, duplicateReason: `bg_task refused: control inbox injection threw for pueue:${numericId}: ${detail}${tail}` };
		}
		if (injected.code !== 0) {
			const detail = (injected.stderr || injected.stdout).trim() || "unknown Pueue error";
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			return { ok: false, duplicateReason: `bg_task refused: control inbox injection failed for pueue:${numericId}: ${detail}${tail}` };
		}
	}
	// Post-add, pre-start: the task is Stashed (nothing can spawn), so
	// slow git is safe here. Create fills the claimed dir, then start
	// releases the task into the real tree. Any failure removes the
	// Stashed task is impossible (no id to kill) — instead the claimed
	// dir + placeholder are rolled back and nothing is queued.
	// The dispatch record's fields are all known while the task is still
	// Stashed (the numeric id and the minted inbox path exist before any
	// start call). Built once here so every inbox dispatch can persist it
	// BEFORE releasing the task (C1) and every other path persists it in
	// the usual post-start sequence below.
	const dispatchEntry: NoteDispatchEntry = {
		group: groupName,
		onCompletion: plan.effectiveOnCompletion,
		command: (extra.commandPreview ?? command).slice(0, 200),
		queuedAt: Date.now(),
		chainAfter: plan.afterList,
		// chains++: no chainId/isTail written (compat fields stay on the
		// entry type for legacy blob reads).
		completionInstruction: labelInput.completionInstruction,
		...(extra.subagentAgent ? { subagentAgent: extra.subagentAgent } : {}),
		...(plan.delayExpr !== undefined ? { delay: plan.delayExpr } : {}),
		...(controlInboxDir !== undefined ? { controlInbox: controlInboxDir } : {}),
	};
	// Set once the dispatch record is persisted. An inbox dispatch
	// persists it BEFORE pueue start (so a /reload in the start→persist
	// window cannot lose the record and leave the task permanently
	// unsteerable); every other path persists it post-start.
	let dispatchRecorded = false;
	let ephemeralClaim: EphemeralClaim | undefined;
	if (managed) {
		// N1: ephemeral settles under pi-agent-<id> (pending slug is
		// provisional); named settles under its STABLE slug (claim and
		// settle share the path key — no rename, dirs never moved either
		// way). Both ride the same create (resume-tolerant BASE refresh).
		const createSlug = ephemeral?.pendingSlug ?? named!.slug;
		const settleSlug = ephemeral?.pendingSlug ?? named!.slug;
		const finalSlug = ephemeral !== undefined ? `pi-agent-${numericId}` : named!.slug;
		const claimedPath = pendingEphemeral?.path;
		if (!claimedPath) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			throw new Error(`worktree missing claim state${tail} — never run unisolated`);
		}
		let created: Awaited<ReturnType<NonNullable<typeof runners.createEphemeral>>>;
		try {
			created = runners.createEphemeral
				? await runners.createEphemeral(createSlug, claimedPath, worktreeBranchName(createSlug), extra.signal)
				: { ok: false as const, error: "worktree create hook missing" };
		} catch (error) {
			created = { ok: false as const, error: error instanceof Error ? error.message : String(error) };
		}
		if (!created.ok) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			throw new Error(`worktree creation failed: ${created.error}${tail} — never run unisolated`);
		}
		// Start the Stashed task NOW that its tree exists. Missing
		// pueueStart runner → fail loud (never run unisolated, never
		// leave a Stashed task the user didn't ask for — rollback first).
		if (!runners.pueueStart) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			throw new Error(`worktree start unsupported${tail} — never run unisolated`);
		}
		// C1: a managed dispatch can carry a control inbox too (the
		// subagent tool passes both `worktree` and `controlInbox`), so the
		// record must be persisted before THIS start too — otherwise a
		// /reload in the start→persist window leaves the task
		// permanently unsteerable. The task is still Stashed, which
		// counts as active, so the reconcile path adopts it normally.
		if (wantsInbox) {
			runners.noteDispatch(sessionId, numericId, dispatchEntry);
			dispatchRecorded = true;
		}
		let started: Awaited<ReturnType<NonNullable<typeof runners.pueueStart>>>;
		try {
			started = await runners.pueueStart(numericId, extra.signal);
		} catch (error) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			throw new Error(`worktree start threw: ${error instanceof Error ? error.message : String(error)}${tail} — never run unisolated`);
		}
		if (started.code !== 0) {
			await rollbackEphemeral();
			const tail = await removeStranded(numericId);
			throw new Error(`worktree start failed: ${(started.stderr || started.stdout).trim() || "unknown Pueue error"}${tail}`);
		}
		// Settle carries the REAL branch create made — dirs are never
		// moved/renamed, so the record stays truthful. Ephemeral renames
		// the slug to pi-agent-<id> (+ taskId stamp); named keeps its
		// stable slug (settleNamedRecord upserts on the path key).
		runners.settleEphemeral?.(settleSlug, { path: claimedPath, branch: worktreeBranchName(createSlug), taskId: numericId, baseSha: created.baseSha });
		ephemeralClaim = { slug: finalSlug, path: claimedPath, branch: worktreeBranchName(createSlug), taskId: numericId, baseSha: created.baseSha };
	}
	// #98: a non-worktree inbox dispatch was added --stashed for the
	// injection window above; release it now. A delayed dispatch stays
	// Stashed — the daemon starts it when the delay elapses, with
	// PI_AGENT_INBOX already in its environment (same skip as the waiter).
	if (wantsInbox && !managed && plan.delayExpr === undefined) {
		if (!runners.pueueStart) {
			const tail = await removeStranded(numericId);
			return { ok: false, duplicateReason: `bg_task refused: control inbox dispatch needs pueue start support${tail}` };
		}
		// C1: persist the dispatch record (with controlInbox) BEFORE releasing
		// the task from Stashed. A /reload between start and persist would
		// otherwise lose the record and leave the task permanently
		// unsteerable. The waiter/footer/catchUp still run after start (they
		// assume a running task). removeStranded on a failed start drops the
		// task and inbox as before.
		runners.noteDispatch(sessionId, numericId, dispatchEntry);
		dispatchRecorded = true;
		let started: CliResult;
		try {
			started = await runners.pueueStart(numericId, extra.signal);
		} catch (error) {
			const tail = await removeStranded(numericId);
			const detail = error instanceof Error ? error.message : String(error);
			return { ok: false, duplicateReason: `bg_task refused: control inbox start threw: ${detail}${tail}` };
		}
		if (started.code !== 0) {
			const tail = await removeStranded(numericId);
			const detail = (started.stderr || started.stdout).trim() || "unknown Pueue error";
			return { ok: false, duplicateReason: `bg_task refused: control inbox start failed: ${detail}${tail}` };
		}
	}
	// Persist before the waiter: a /reload between dispatch and
	// completion must not orphan the notify (waiters are in-memory). The
	// non-managed inbox path already persisted the record before start (C1);
	// every other path persists it here, post-start.
	runners.markQueued(sessionId ?? "", numericId);
	runners.noteDispatched();
	if (!dispatchRecorded) runners.noteDispatch(sessionId, numericId, dispatchEntry);
	runners.stampCreatedAt(groupName, numericId);
	// Approach B (Next §6): delayed tasks sit Stashed — `pueue wait -q`
	// blocks forever on them (rc=124), so skip the waiter; the poll /
	// settle flush delivers at terminal, same as reload-orphan adoption.
	if (plan.delayExpr === undefined) runners.spawnWaiter(sessionId, numericId);
	runners.refreshFooter();
	// Fire-and-forget catch-up: a fast task may already be terminal.
	runners.catchUp(sessionId);
	return { ok: true, numericId, plan, ...(ephemeralClaim ? { ephemeral: ephemeralClaim } : {}) };
}
