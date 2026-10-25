// status-log.ts
//
// Deep-read composition for `bg_task action=status` (plan Option A,
// approved 2026-09-27; blocking questions Q-A/Q-B answered 2026-10-01)
// plus the `action=list` text assembly (Track C2-lite, 2026-10-02): the
// list arm's scope label, empty-state, pending-ack and receipt lines are
// pure string assembly over already-shaped inputs, so they live here where
// a test can reach them without the tool body.
//
// Pure and import-safe: no pi, no pueue spawn, no fs. `handleAction` has
// no unit-test entry point (a single call site behind one named
// `ActionRequest` interface since Track C1), so everything that decides
// *what the status read says* lives here, where a test can reach it.
// The tool body only fetches (with the resolved cap) and concatenates.

/** Q-A decision: `logLines="all"` fetches this many lines. Never maps to
 * pueue `--full` — the daemon's own help warns the JSON "cannot be
 * streamed" and huge logs "can use all of your machine's RAM". */
export const DEEP_READ_LINES = 200;

/** Ceiling for an explicit `logLines` integer. `all` means DEEP_READ_LINES; an
 * integer means exactly N, up to this cap.
 *
 * The bound is not about what this extension keeps — MAX_CLI_OUTPUT_CHARS
 * already caps that, after the fact. It is about the daemon: `pueue log
 * --json --lines N` makes pueued materialize a non-streamable JSON blob, and
 * its own help warns that huge logs "can use all of your machine's RAM". An
 * uncapped integer lets a caller hand the daemon an unbounded job, so the
 * ceiling is applied where the request becomes a `--lines` value. */
export const MAX_LOG_LINES = 1000; // Bounds LINE COUNT only. A single very long line can still produce a large response; the 8 MB `runPueue` cap applies to the client side, after pueued has built it, so it does not bound daemon allocation.

export type LogLinesRequest = "all" | number | undefined;

/** Default `action=wait` timeout: bounded, never indefinite — a wait that
 * outlives the caller's patience is a hung turn, not a feature. */
export const WAIT_TIMEOUT_MS = 5 * 60 * 1000;

/** Ceiling for an explicit `timeout` — beyond this the caller should
 * re-wait (each wait returns current states, so chaining loses nothing). */
export const MAX_WAIT_TIMEOUT_MS = 30 * 60 * 1000;

/** Validate the raw `timeout` tool param (seconds). Garbage drops to
 * `undefined` (default wait), same fail-open contract as
 * `parsePriority`/`parseDelay`. Clamped to MAX_WAIT_TIMEOUT_MS. */
export function parseWaitTimeout(raw: unknown): number | undefined {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
	return Math.min(Math.floor(raw * 1000), MAX_WAIT_TIMEOUT_MS);
}

/** Split a multi-id `id` param ("pueue:1, pueue:3", "1 2", agent://
 * refs) into raw tokens. Delimiter-only values yield zero tokens.
 * Resolution (numeric vs agent://) happens per token at the call site —
 * this only tokenizes, so the empty-token rule stays in one place. */
export function parseWaitIds(value: string | undefined): string[] {
	if (!value) return [];
	return value.split(/[\s,]+/).map((t) => t.trim()).filter((t) => t.length > 0);
}

/** Build the `pueue wait` argument vector for the resolved target ids.
 *
 * `-g` is emitted only for a wait that covers the caller's whole group.
 * pueue resolves a selection as `all` > `group` > `task_ids` (pueue v4.0.4,
 * `client/commands/mod.rs:selection_from_params`), so pairing `-g` with
 * explicit ids does not scope the wait to those ids — it silently discards
 * them and waits for the entire group instead. `groupScoped` is therefore
 * false for an explicit-id wait, and false whenever the wait's group holds a
 * `Stashed` task: `-g` re-admits it whether or not it was in the caller's
 * scope, so naming the remaining ids is the only way to leave it out.
 *
 * `planWait` is the caller: it owns the order — split, then decide scope. */
export function buildWaitArgs(input: {
	targets: number[];
	groups: string[];
	groupScoped: boolean;
}): string[] {
	const groupFlag = input.groupScoped && input.groups.length === 1 ? ["-g", input.groups[0]!] : [];
	return ["wait", "-q", ...groupFlag, ...input.targets.map(String)];
}

/** Split wait targets into the ones `pueue wait` can settle and the ones it
 * cannot. A stashed task settles only once it is enqueued — a `delay:` stash
 * re-enqueues at `enqueue_at`, a plain stash waits for `pueue enqueue` — and
 * `pueue wait` returns when its targets are done, not when they are enqueued,
 * so were a stashed target waited on, the caller would block until the task
 * finishes — never, for a plain stash — or until its own timeout or an abort,
 * whichever comes first.
 *
 * The dispatch, restart and reload paths are weaker guards, not the same one:
 * each keys on a recorded `delay:`, not on the state. `task-dispatch.ts` skips
 * its waiter when `delayExpr` is set, `restartLinks` (in `task-backend.ts`)
 * when the previous run recorded a delay, and `delivery.ts` when the task is
 * still `stashed` *and* carries a delay. A plain stash keeps its waiter on all
 * three.
 *
 * `Paused` is the same shape for a different reason (#41): a paused task is not
 * done, so `pueue wait` blocks until the caller's timeout — measured on a real
 * daemon, `Running` → `Paused`, then `timeout 6 pueue wait -q <id>` → rc=124 at
 * 6007ms. It is kept in its own bucket rather than merged into `stashed` because
 * the two call for different words: a stash settles when a human enqueues it,
 * a pause continues when it (or its group) is resumed. Collapsing them would
 * describe one of the two wrongly.
 *
 * `Queued` and `Locked` deliberately stay waitable — the rule is not "not-done
 * means skip". A queued task will run, and a lock is dependency-transient, so
 * both settle on their own; waiting on them is correct, not a hang.
 *
 * Unrecognized states stay waitable: the split removes only what pueue will
 * demonstrably not settle. */
export function splitWaitTargets(
	targets: number[],
	stateOf: (id: number) => string,
): { waitable: number[]; stashed: number[]; paused: number[] } {
	const waitable: number[] = [];
	const stashed: number[] = [];
	const paused: number[] = [];
	for (const id of targets) {
		const state = stateOf(id);
		if (state === "stashed") stashed.push(id);
		else if (state === "paused") paused.push(id);
		else waitable.push(id);
	}
	return { waitable, stashed, paused };
}

/** The whole wait decision as data: nothing to wait for, only stashed
 * targets, or the ids and argument vector to wait on.
 *
 * This is a module of its own because `handleAction` has no unit-test entry
 * point: without it, both rules that keep the wait short — drop `Stashed`
 * targets, and emit `-g` only for a group with nothing stashed in it — are
 * reachable only through a live session.
 *
 * `stashedGroups` must describe the wait's whole group, not just the caller's
 * scope: `-g` selects every task in the group, so a stashed task outside the
 * scope is re-admitted by the flag. Dropping the flag narrows the wait to the
 * caller's own ids — the only direction available, since `-g` cannot exclude
 * anything.
 *
 * `scopeIsSession` says the wait's targets are the session's own tasks. Only
 * then may `-g` stand in for the ids. A directory scope is a filter the caller
 * named, and `-g` would replace it with every task in the group — including
 * tasks in other directories, which the caller did not ask to wait for. The
 * ids are named instead, which is the only direction available: `-g` can
 * widen a wait, never narrow it.
 *
 * `isolatedGroup` is the name of the group this session owns alone, and `-g`
 * may stand in for the ids only for that group. The legacy migration group is
 * named after the last eight characters of the session id, so two sessions can
 * share it, and the default group belongs to no session at all: `-g` there
 * waits for tasks this session never asked about. The ids are named instead. */
export type WaitPlan =
	| { kind: "empty" }
	| { kind: "nothing-to-wait-for"; stashed: number[]; paused: number[] }
	| { kind: "wait"; ids: number[]; stashed: number[]; paused: number[]; args: string[] };

export function planWait(input: {
	targets: number[];
	explicitIds: boolean;
	scopeIsSession: boolean;
	isolatedGroup: string | undefined;
	states: Map<number, string>;
	groupOf: (id: number) => string;
	stashedGroups: ReadonlySet<string>;
	pausedGroups: ReadonlySet<string>;
}): WaitPlan {
	if (input.targets.length === 0) return { kind: "empty" };
	const { waitable, stashed, paused } = splitWaitTargets(input.targets, (id) => input.states.get(id) ?? "unknown");
	if (waitable.length === 0) return { kind: "nothing-to-wait-for", stashed, paused };
	const groups = [...new Set(waitable.map((id) => input.groupOf(id)))];
	// Any unsettleable task in the group would be re-admitted by `-g`, so the flag
	// has to go for a paused one too.
	const groupHoldsUnsettleable = groups.some(
		(group) => input.stashedGroups.has(group) || input.pausedGroups.has(group),
	);
	// `-g` stands for every task in the group, so it may stand in for the ids
	// only when the group holds this session's tasks and no one else's.
	const groupIsIsolated =
		input.isolatedGroup !== undefined &&
		groups.length === 1 &&
		groups[0] === input.isolatedGroup;
	return {
		kind: "wait",
		ids: waitable,
		stashed,
		paused,
		args: buildWaitArgs({
			targets: waitable,
			groups,
			groupScoped:
				!input.explicitIds &&
				input.scopeIsSession &&
				groupIsIsolated &&
				stashed.length === 0 &&
				paused.length === 0 &&
				!groupHoldsUnsettleable,
		}),
	};
}

/** Why a paused target was not waited on. The caller names the ids once, so this
 * says only the reason — a stash waits for a human `enqueue`, a pause continues
 * once it or its group is resumed, and mixing the two sentences would tell half
 * the callers something untrue about their task. */
export function pausedReason(): string {
	return "A paused task is not done, so a wait would have run to the timeout; resume it (or its group) to continue.";
}

/** Why a stashed target was not waited on. Kept separate from `pausedReason` for
 * the reason above. #29 established the `delay:`-vs-plain distinction and spelled
 * it out in its "Nothing to wait for" line, but its "Not waited on" line said only
 * "settle only once enqueued". Here BOTH lines come from this one reason, so the
 * shorter wording cannot drop the distinction on the path #29 did not cover. */
export function stashedReason(): string {
	return "Stashed tasks settle only once enqueued — a `delay:` stash when its delay elapses, a plain one when it is enqueued — so a wait would have ended at whichever came first: the task finishing, or the timeout.";
}

/** The idle states present in a plan, each with the ids in it, so a caller can
 * say `pueue:1 is paused` or `pueue:1 is paused and pueue:2 is stashed`. Every
 * id is named with the state IT is in: one clause for both states would say
 * that every id is in both of them. Ids are rendered by the caller with
 * whatever display function the surface uses. */
export function unsettleableClause(
	plan: { paused: number[]; stashed: number[] },
	display: (id: number) => string = String,
): string {
	const clauses: string[] = [];
	if (plan.paused.length > 0) {
		clauses.push(`${plan.paused.map(display).join(", ")} ${plan.paused.length > 1 ? "are" : "is"} paused`);
	}
	if (plan.stashed.length > 0) {
		clauses.push(`${plan.stashed.map(display).join(", ")} ${plan.stashed.length > 1 ? "are" : "is"} stashed`);
	}
	return clauses.join(" and ");
}

/** The whole "nothing to wait for" line, composed from the plan. Exists as one
 * function because the round-1 bug lived in this composition, not in the parts:
 * the ids were rendered by the helpers AND by the prefix, which duplicated them and
 * dropped the `pueue:` prefix the issue asks for. A caller that assembles the
 * string inline cannot be tested, so it is assembled here. */
export function composeNothingToWaitFor(
	plan: { paused: number[]; stashed: number[] },
	display: (id: number) => string = String,
): string {
	const reasons = [plan.paused.length > 0 ? pausedReason() : "", plan.stashed.length > 0 ? stashedReason() : ""]
		.filter((part) => part.length > 0)
		.join(" ");
	return `Nothing to wait for: ${unsettleableClause(plan, display)}. ${reasons}`;
}

/** The "Not waited on:" fragment appended to a settled wait's header. Same reason
 * as `composeNothingToWaitFor` for living here. */
export function composeNotWaitedOn(
	plan: { paused: number[]; stashed: number[] },
	display: (id: number) => string = String,
): string {
	const reasons = [plan.paused.length > 0 ? pausedReason() : "", plan.stashed.length > 0 ? stashedReason() : ""].filter(
		(part) => part.length > 0,
	);
	if (reasons.length === 0) return "";
	return `\nNot waited on: ${unsettleableClause(plan, display)} — ${reasons.join(" ")}`;
}

/** Render one waited task's result block: state line + tail. Terminal
 * states read as outcomes; anything else reads as still-running (the
 * timeout path) — the caller sees which ids settled and which did not
 * without re-polling. */
export function composeWaitBlock(input: {
	displayId: string;
	state: string;
	result?: string;
	exitCode?: number;
	command?: string;
	tail: string;
	settled: boolean;
}): string {
	const outcome = input.settled
		? `${input.state}${input.result ? ` (${input.result})` : ""}${input.exitCode === undefined ? "" : `, exit ${input.exitCode}`}`
		: `${input.state} (still running — timeout reached)`;
	const cmd = input.command ? `\ncommand: ${input.command}` : "";
	return `Task ${input.displayId}: ${outcome}${cmd}\n${input.tail}`;
}

/** Validate the raw `logLines` tool param. Garbage drops to `undefined`
 * (default tail), the same fail-open contract as `parsePriority`/`parseDelay`.
 * The schema already constrains the shape; this is belt-and-braces because
 * the value crosses an untyped `params` record. */
export function parseLogLines(raw: unknown): LogLinesRequest {
	if (raw === "all") return "all";
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
	return undefined;
}

/** The `pueue log --lines N` value for a request. Default path is
 * byte-identical to pre-Option-A behavior (`--lines LOG_LINES`). An explicit
 * integer is honoured exactly, then clamped to MAX_LOG_LINES so the daemon
 * never receives an unbounded `--lines`. `parseLogLines` stays a pure
 * validator: clamping lives here, where the request becomes a CLI argument,
 * which also keeps the original request available for `logLinesClampNote`. */
export function logLinesArg(requested: LogLinesRequest, defaultLines: number): number {
	if (requested === "all") return DEEP_READ_LINES;
	if (requested !== undefined) return Math.min(requested, MAX_LOG_LINES);
	return defaultLines;
}

/** Disclose a clamped request. Fires on the request, not the output, so it
 * appears even when the tail never filled the cap — otherwise a running task
 * read at a clamped depth would silently answer a different question than
 * the one asked. Undefined when nothing was clamped, including `all`. */
export function logLinesClampNote(requested: LogLinesRequest, cap: number): string | undefined {
	if (typeof requested !== "number" || requested <= cap) return undefined;
	return `Requested ${requested} lines, above the ${cap}-line ceiling — showing the last ${cap}.`;
}

/** Physical line count of a returned tail. A trailing newline is a line
 * terminator, not an extra line; empty output is zero lines. */
export function countTailLines(output: string): number {
	if (!output) return 0;
	const lines = output.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

/** Which of the three shapes a `pueue log --json` read came back in.
 *
 * Exit code is checked FIRST: a nonzero (or null / signal) exit means the
 * read failed even when stdout is blank — daemon-unreachable lands as
 * `code: 1, stdout: ""`, and reporting that as `empty` would render
 * "(no output yet)" over a connection failure. Only a clean exit with
 * blank stdout is genuinely empty.
 *
 * Split out because the destructive case is easy to get wrong and impossible
 * to see from the call site: `runPueue` terminates the child once stdout
 * reaches its 8 MB cap, so a large log arrives as a PARTIAL body under a
 * non-zero exit. A shape test of `code === 0 && stdout` skips parsing there
 * and reports an empty log — telling the caller a task that produced megabytes
 * produced nothing.
 */
export type LogReadShape = "empty" | "decode-attempt" | "undecodable";

export function logReadShape(read: { code: number | null; stdout: string }): LogReadShape {
	if (read.code !== 0) return "undecodable";
	if (!read.stdout.trim()) return "empty";
	return "decode-attempt";
}

/** The `--- tail (N lines) ---` block. N is the cap actually requested —
 * identical to the old hard-coded template when the default is in effect.
 * `decodeNote` replaces the empty placeholder when the fetch returned
 * something that would not parse, so a truncated read is never reported as an
 * empty log. */
export function composeStatusTail(cap: number, output: string, decodeNote?: string): string {
	return `--- tail (${cap} lines) ---\n${output || decodeNote || "(no output yet)"}`;
}

/** Q-B decision: the truncation note fires on TERMINAL tasks only — a
 * running task's short tail is a live window, not a truncation, and
 * prompting there invites the polling the tool description forbids.
 *
 * Firing gate: the returned tail filled the requested cap. That is the
 * sole signal pueue exposes (no `total_lines` in `pueue log --json`), so
 * an exactly-cap-line log false-positives once — accepted by decision
 * (cost: one wasted call) over per-call bookkeeping.
 */
export function statusTruncationNote(input: {
	cap: number;
	fetchedLines: number;
	terminal: boolean;
}): string | undefined {
	if (!input.terminal) return undefined;
	if (input.fetchedLines < input.cap) return undefined;
	const base = `… earlier output truncated — showing the last ${input.cap} lines.`;
	return input.cap < DEEP_READ_LINES ? `${base} Deeper read: logLines=${DEEP_READ_LINES} or logLines=all.` : base;
}

/** One receipt as rendered on the list trace line: `id=state`, plus the
 * content hash (resend vs rerun) and the drop reason when present. Takes
 * the sender's `Receipt` shape directly (taskId is the `pueue:N` display
 * string) so no adapter layer sits between the ledger and the composer.
 * (Import sits with the type, not the header: status-log.ts is otherwise
 * import-free, and the single type-only import is clearest at its use.) */
import type { Receipt } from "./delivery-sender.ts";
export type ListReceipt = Pick<Receipt, "taskId" | "state" | "hash" | "reason">;

/** Human label for a list scope. The mapping is a UI decision, so it sits
 * with the other composition — the tool passes the scope through. */
export function listScopeLabel(scope: "session" | "directory" | "all"): string {
	return scope === "session" ? "current session" : scope === "directory" ? "current directory" : "all bg-tasks tasks";
}

/** The full `action=list` body text (Track C2-lite): row lines plus the
 * pending-ack and receipt trace lines. All inputs are pre-shaped plain
 * data — the tool body fetches (snapshots, delivery stats, sender
 * receipts) and this decides what the list says. Empty task list renders
 * the honest empty-state, never a bare header. */
export function composeListBody(input: {
	scope: "session" | "directory" | "all";
	rowLines: string[];
	delivery: { sends: number; confirms: number; flushes: number; queued: number };
	receipts: ListReceipt[];
	dupeSummary: string;
}): string {
	const scopeLabel = listScopeLabel(input.scope);
	if (input.rowLines.length === 0) return `No background tasks in the ${scopeLabel}.`;
	// Pending-ack visibility (deterministic-delivery fix): how many
	// queued notifies are still unacked. If this stays >0 across
	// settles, the flush path (not delivery) is stuck — observable
	// without guessing.
	const ackLine = input.delivery.queued > 0
		? `\npending-ack: ${input.delivery.queued} queued notify(ies) unacked (sent=${input.delivery.sends} confirmed=${input.delivery.confirms} flushes=${input.delivery.flushes})`
		: "";
	// Receipt trace (plan row 7): per-id last state so "where did my
	// reply go" is a lookup, not a five-file hunt. Session-scoped.
	const receiptLine = input.receipts.length > 0
		? `\nreceipts: ${input.receipts.map((r) => `${r.taskId}=${r.state}${r.hash ? `#${r.hash}` : ""}${r.reason ? `(${r.reason})` : ""}`).join(", ")}${input.dupeSummary ? `\n${input.dupeSummary}` : ""}`
		: "";
	return `Background tasks (${input.rowLines.length}, ${scopeLabel}):\n${input.rowLines.join("\n")}${ackLine}${receiptLine}`;
}
