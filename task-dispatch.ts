// task-dispatch.ts
//
// One dispatch module behind the bg_task/subagent seam (C3, Q4 + Q8).
// Both dispatch paths — bg_task `start` (index.ts) and subagent
// `runSingleAgentBackground` (subagent.ts) — share verbatim logic:
// chain-mint, after/priority/delay parsing, label assembly, the
// noteDispatch → stamp → waiter → catchUp post-add sequence. Before C3
// that logic was duplicated and subagent.ts reached back into index.ts
// via dynamic `await import("./index.ts")` (the fallow-confirmed
// index.ts ↔ subagent.ts cycle). Both callers cross one dispatchTask
// interface with injected runners; Delivery/pueue specifics stay inside.
//
// Depth notes: callers learn dispatchTask + the runner types. Label
// grammar, chain-mint, KTD2 silent-forcing, and the post-add delivery
// sequence stay inside. Tests drive the interface with fake runners;
// no daemon, no extension host required.

import {
	sessionLabel,
	parseAfterIds,
	parseChainParam,
	mintChainId,
	parsePriority,
	priorityArgs,
	parseDelay,
	delayArgs,
	type CompletionMode,
} from "./task-label.ts";
import { displayId } from "./task-state.ts";
import type { CliResult } from "./pueue-process.ts";

export type DispatchWake = "silent" | "notify" | "follow-up";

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
	extra?: string[];
};

/** Resolved dispatch plan: everything the runners need, computed pure. */
export type DispatchPlan = {
	afterList: number[];
	chainId: string | undefined;
	isTail: boolean;
	effectiveOnCompletion: CompletionMode;
	suppressedNote: string;
	label: string;
	delayExpr: string | undefined;
	addArgs: string[];
};

export type DispatchArgsInput = {
	command: string;
	groupName: string;
	workingDirectory: string;
	priority?: number;
};

/** Injected runners (Q8): pueue add, group-run wrapper, delivery hooks.
 * Prod wires the real daemon + Delivery; tests inject scripts. */
export type DispatchRunners = {
	pueueAdd: (addArgs: string[], signal?: AbortSignal) => Promise<CliResult>;
	groupRun: <T>(groupName: string, operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
	listSessionTasks: (sessionId: string | undefined, groupNames: readonly string[], signal?: AbortSignal) => Promise<Array<{ id: number }>>;
	findDuplicate: (command: string) => { taskId?: number } | undefined;
	syncPolicy: (tasks: Array<{ id: number; command: string }>) => void;
	markQueued: (sessionId: string, numericId: number) => void;
	noteDispatched: () => void;
	noteDispatch: (
		sessionId: string | undefined,
		numericId: number,
		entry: {
			group?: string;
			onCompletion?: CompletionMode;
			command?: string;
			queuedAt: number;
			chainAfter?: number[];
			chainId?: string;
			isTail?: boolean;
			completionInstruction?: string;
			subagentAgent?: string;
			delay?: string;
		},
	) => void;
	stampCreatedAt: (groupName: string, numericId: number) => void;
	spawnWaiter: (sessionId: string | undefined, numericId: number) => void;
	catchUp: (sessionId: string | undefined) => void;
	refreshFooter: () => void;
};

export type DispatchOutcome =
	| { ok: false; duplicateReason: string }
	| { ok: true; numericId: number; plan: DispatchPlan };

/** Pure plan: chain-mint, label assembly, add-args. No I/O. */
export function planDispatch(
	input: DispatchLabelInput,
	args: DispatchArgsInput,
	onCompletionDefault: CompletionMode = "follow-up",
): DispatchPlan {
	const instructionForLabel = (input.completionInstruction || "").slice(0, 300).replace(/;/g, ",");
	const afterList = parseAfterIds(input.after);
	// Chain-first (U2): `chain:"new"` mints once here; later links pass
	// the minted id. Non-tail chain links force silent (KTD2) — the race
	// disappears because a link never allowed a wake can never notify.
	let chainId: string | undefined;
	const chainParsed = parseChainParam(input.chain);
	if (chainParsed?.kind === "new") chainId = mintChainId();
	else if (chainParsed?.kind === "id") chainId = chainParsed.id;
	const isTail = input.tail === true && chainId !== undefined;
	const effectiveOnCompletion = chainId && !isTail ? ("silent" as const) : (input.onCompletion ?? onCompletionDefault);
	const suppressedNote = chainId && !isTail && (input.onCompletion ?? onCompletionDefault) !== "silent"
		? ` (chain ${chainId} non-tail: wake forced silent)`
		: "";
	const baseLabel = sessionLabel(input.sessionId, effectiveOnCompletion);
	const labelParts = [baseLabel ?? `pi-session:${input.sessionId};completion:${effectiveOnCompletion}`];
	if (instructionForLabel) labelParts.push(`note:${instructionForLabel}`);
	if (afterList.length > 0) labelParts.push(`chain:${afterList.join(",")}`);
	if (chainId) labelParts.push(`chainid:${chainId}`);
	if (isTail) labelParts.push("tail:1");
	for (const part of input.extra ?? []) if (part) labelParts.push(part);
	const label = labelParts.join(";");
	const delayExpr = parseDelay(input.delay);
	const addArgs = [
		"add", "--print-task-id", "--group", args.groupName, "--working-directory", args.workingDirectory,
		...(afterList.length > 0 ? ["--after", ...afterList.map(String)] : []),
		...priorityArgs(parsePriority(input.priority)),
		...delayArgs(delayExpr),
		...(label ? ["--label", label] : []), "--", args.command,
	];
	return { afterList, chainId, isTail, effectiveOnCompletion, suppressedNote, label, delayExpr, addArgs };
}

/** Queued-task line shared by both paths' tool results. */
export function dispatchQueuedText(numericId: number, plan: DispatchPlan, groupName: string): string {
	return `Started background task ${displayId(numericId)} [queued] with onCompletion=${plan.effectiveOnCompletion}${plan.suppressedNote}${plan.chainId ? ` chain=${plan.chainId}${plan.isTail ? " (tail)" : ""}` : ""}${plan.delayExpr !== undefined ? ` delayed until "${plan.delayExpr}"` : ""} (group: ${groupName}).`;
}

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
		duplicateReason: (conflict: { taskId?: number }) => string;
		commandPreview?: string;
		subagentAgent?: string;
		signal?: AbortSignal;
	},
): Promise<DispatchOutcome> {
	const groupName = groupNames[0]!;
	const plan = planDispatch(
		{ ...labelInput, priority: extra.priority ?? labelInput.priority },
		{ command, groupName, workingDirectory },
	);
	// In-lock duplicate close (the `tool_call` hook→`pueue add` race):
	// the same live-daemon check runs atomically with the add inside
	// the group lock, so two same-text submits cannot both pass.
	const add = await runners.groupRun(groupName, async () => {
		try {
			const live = await runners.listSessionTasks(sessionId, groupNames, extra.signal);
			runners.syncPolicy(live.map((t) => ({ id: t.id, command: "" })));
		} catch {
			// Daemon read failed: fall back to the memory map below.
		}
		const raced = runners.findDuplicate(command);
		if (raced) return { raced } as const;
		return { added: await runners.pueueAdd(plan.addArgs, extra.signal) } as const;
	}, extra.signal);
	if ("raced" in add) return { ok: false, duplicateReason: extra.duplicateReason(add.raced) };
	if (add.added.code !== 0) {
		const detail = (add.added.stderr || add.added.stdout).trim() || "unknown Pueue error";
		throw new Error(`pueue add failed (exit ${add.added.code}): ${detail}`);
	}
	const match = add.added.stdout.match(/\d+/);
	if (!match) throw new Error(`pueue add returned no task id: ${add.added.stdout.trim()}`);
	const numericId = Number(match[0]);
	// Persist before the waiter: a /reload between dispatch and
	// completion must not orphan the notify (waiters are in-memory).
	runners.markQueued(sessionId ?? "", numericId);
	runners.noteDispatched();
	runners.noteDispatch(sessionId, numericId, {
		group: groupName,
		onCompletion: plan.effectiveOnCompletion,
		command: (extra.commandPreview ?? command).slice(0, 200),
		queuedAt: Date.now(),
		chainAfter: plan.afterList,
		chainId: plan.chainId,
		isTail: plan.isTail,
		completionInstruction: labelInput.completionInstruction,
		...(extra.subagentAgent ? { subagentAgent: extra.subagentAgent } : {}),
		...(plan.delayExpr !== undefined ? { delay: plan.delayExpr } : {}),
	});
	runners.stampCreatedAt(groupName, numericId);
	// Approach B (Next §6): delayed tasks sit Stashed — `pueue wait -q`
	// blocks forever on them (rc=124), so skip the waiter; the poll /
	// settle flush delivers at terminal, same as reload-orphan adoption.
	if (plan.delayExpr === undefined) runners.spawnWaiter(sessionId, numericId);
	runners.refreshFooter();
	// Fire-and-forget catch-up: a fast task may already be terminal.
	runners.catchUp(sessionId);
	return { ok: true, numericId, plan };
}
