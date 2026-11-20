import { StringEnum } from "@earendil-works/pi-ai";
import type { CodemodeToolDetails, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { boundedText, plainText, plainTextMultiline } from "../lib/output-limits.ts";
import { renderDockLines } from "./dock-view.ts";
import { reduceTodo } from "./reducer.ts";
import { isTodoState } from "./state.ts";
import type { TodoAction, TodoState } from "./types.ts";

const TODO_TOOL_NAME = "todo";
const WIDGET_KEY = "todo-dock";
const STATUS_KEY = "todo";
/** Built-in tool whose nested calls are recorded in its own result, not as `todo` toolResults. */
const CODEMODE_TOOL_NAME = "codemode";
/** Slash command that collapses/expands the dock; also shown in the dock header. */
const TOGGLE_COMMAND = "/todos";
/** Custom entry type carrying a checklist reset that has no tool result of its own. */
const CLEAR_ENTRY_TYPE = "todo-clear";
/** Custom entry type carrying the authoritative checklist snapshot after every change. */
const STATE_ENTRY_TYPE = "todo-state";

/**
 * Cap on the model-visible task summary in the completion reminder.
 *
 * The reminder is re-sent on every nudge, so an unbounded summary would spend
 * the context budget twice per stuck turn. A task description is a short
 * imperative line, so a few hundred characters each is already generous, and
 * only the first few tasks are listed.
 */
const MAX_REMINDER_TASK_CHARS = 200;
const MAX_REMINDER_TASKS = 20;

/**
 * Bound one task description for the reminder, on a single line.
 *
 * `boundedText` marks a cut with newlines, which would break the rule that
 * each task occupies exactly one line — a task line that carries a newline
 * could forge a second reminder line. Fold the marker back into the line.
 */
function summarizeTaskText(text: string): string {
	return boundedText(text, MAX_REMINDER_TASK_CHARS, "task text").replace(/\s+/g, " ").trim();
}

/**
 * Replay the `todo` calls a codemode script made, in recorded order.
 *
 * Codemode runs nested calls through the tool pipeline, so the live checklist
 * changes — but the result is persisted inside the codemode toolResult's
 * `details.calls` instead of as `todo` toolResults, which branch replay cannot
 * see. Only "ok" calls are replayed: a failed call never changed the live
 * state, and `args` is a display preview that truncates long payloads, so an
 * unparseable record is skipped rather than guessed at.
 */
function replayCodemodeTodoCalls(current: TodoState, details: unknown): TodoState {
	const calls = (details as CodemodeToolDetails | undefined)?.calls;
	if (!Array.isArray(calls)) return current;

	let next = current;
	for (const call of calls) {
		if (call.name !== TODO_TOOL_NAME || call.status !== "ok") continue;
		try {
			const params: unknown = JSON.parse(call.args);
			if (typeof params !== "object" || params === null || Array.isArray(params)) continue;
			const p = params as Record<string, unknown>;
			next = reduceTodo(next, {
				type: p.action as TodoAction,
				text: typeof p.text === "string" ? p.text : undefined,
				id: typeof p.id === "number" ? p.id : undefined,
				ids: Array.isArray(p.ids) ? (p.ids as number[]) : undefined,
				note: typeof p.note === "string" ? p.note : undefined,
				blockedBy: Array.isArray(p.blockedBy) ? (p.blockedBy as number[]) : undefined,
				group: typeof p.group === "string" ? p.group : undefined,
			}).state;
		} catch {
			// Persisted args are untrusted; one bad record must not stop replay.
			continue;
		}
	}
	return next;
}

const EMPTY_STATE: TodoState = { items: [], nextId: 1 };

const TodoParams = Type.Object({
	action: StringEnum(["list", "add", "start", "complete", "cancel", "clear"] as const),
	text: Type.Optional(Type.String({ description: "Task description (required for 'add')" })),
	id: Type.Optional(Type.Number({ description: "Target task ID (for 'start', 'complete', 'cancel')" })),
	ids: Type.Optional(Type.Array(Type.Number(), { description: "Optional batch of task IDs for 'start'" })),
	note: Type.Optional(Type.String({ description: "Optional rationale/reason when cancelling a task" })),
	blockedBy: Type.Optional(
		Type.Array(Type.Number(), {
			description:
				"IDs of tasks that must be completed before this one can be started (optional, for 'add'). Every ID must already exist.",
		}),
	),
	group: Type.Optional(
		Type.String({ description: "Optional free-text label for the task, e.g. a phase name (for 'add')" }),
	),
});

export default function todoExtension(pi: ExtensionAPI): void {
	let state: TodoState = { items: [], nextId: 1 };
	let dockCollapsed = false;
	let completionNudges = 0;

	const updateUI = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;

		// 1. Widget above editor
		if (state.items.length === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		} else {
			ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => {
				// Render against the width the widget actually gets, not a fixed 80.
				return {
					render: (width: number) =>
						renderDockLines(state, theme, width, {
							collapsed: dockCollapsed,
							toggleHint: TOGGLE_COMMAND,
						}) ?? [],
					invalidate: () => {},
				};
			});
		}

		// 2. Footer status count
		const total = state.items.length;
		if (total === 0) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} else {
			const done = state.items.filter((t) => t.status === "completed").length;
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", `☑ ${done}/${total}`));
		}
	};

	/**
	 * Reconstruct state from session entries on the current branch.
	 *
	 * Every persisted source is untrusted: a snapshot may predate a schema
	 * change or be malformed, so each one is validated before it is applied.
	 */
	const reconstructState = (ctx: ExtensionContext) => {
		const entries = ctx.sessionManager.getBranch();

		state = EMPTY_STATE;
		// Codemode records nested calls inside its own toolResult instead of
		// leaving `todo` toolResults, so branches written before state entries
		// existed need those calls replayed. A valid state entry is a cumulative
		// snapshot that already includes every earlier mutation, and it is
		// appended while the mutation runs — before the codemode result that
		// carried it — so replay stops at the first adopted snapshot. A
		// malformed one must not stop it: it would strip legacy mutations.
		let snapshotAdopted = false;

		for (const entry of entries) {
			if (entry.type === "custom") {
				if (entry.customType === CLEAR_ENTRY_TYPE) state = EMPTY_STATE;
				else if (entry.customType === STATE_ENTRY_TYPE) {
					// Codemode and other batched invocations run this tool without
					// leaving a `todo` toolResult whose `details.state` branch
					// replay can read, so every mutation also persists a custom
					// entry (see execute).
					const snapshot = (entry.data as { state?: unknown } | undefined)?.state;
					if (isTodoState(snapshot)) {
						state = snapshot;
						snapshotAdopted = true;
					}
				}
				continue;
			}
			if (entry.type !== "message") continue;

			const msg = entry.message;
			if (msg.role !== "toolResult") continue;

			if (msg.toolName === CODEMODE_TOOL_NAME) {
				if (!snapshotAdopted) state = replayCodemodeTodoCalls(state, msg.details);
				continue;
			}
			if (msg.toolName !== TODO_TOOL_NAME) continue;

			const snapshot = (msg.details as { state?: unknown } | undefined)?.state;
			if (isTodoState(snapshot)) {
				state = snapshot;
			}
		}

		updateUI(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		completionNudges = 0;
		reconstructState(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// The nudge budget is per run. `agent_settled` fires once when a run
	// finishes, so a continuation nudge cannot reset its own budget, while a new
	// turn (typed prompt, follow-up, steer, or a branch replay that aborted the
	// run) always starts from zero.
	pi.on("agent_settled", async () => {
		completionNudges = 0;
	});

	// On new user input: retire a checklist whose items are all settled
	// (completed or cancelled).
	//
	// Only a user-typed prompt counts. Extension- and RPC-sourced prompts
	// (scheduler follow-ups, nested agents, queued continuations) are not the
	// user ending a turn, and a mid-run steer still has a model using this
	// checklist — retiring it there would make the next `todo` call operate on
	// an empty plan and silently drop completed work.
	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive" || !ctx.isIdle()) {
			return { action: "continue" };
		}
		const allSettled = state.items.every((item) => item.status === "completed" || item.status === "cancelled");
		if (state.items.length > 0 && allSettled) {
			state = EMPTY_STATE;
			// Persist the reset so a later session_tree replay cannot resurrect it.
			pi.appendEntry(CLEAR_ENTRY_TYPE, {});
			updateUI(ctx);
		}
		return { action: "continue" };
	});

	// Completion guard: verify all tasks are settled before ending the turn
	pi.on("agent_before_settle", async (event, _ctx) => {
		const unfinished = state.items.filter((item) => item.status === "pending" || item.status === "in_progress");
		if (unfinished.length === 0) {
			return;
		}

		// Cap consecutive nudges per run to prevent infinite loops if the agent is stuck
		const MAX_NUDGES = 2;
		if (completionNudges >= MAX_NUDGES) {
			return;
		}
		completionNudges++;

		// Task text is model-supplied and can carry newlines or control bytes; keep each
		// entry on one line so it cannot forge extra reminder lines, and bound each
		// entry so a large checklist cannot flood the model's context on every nudge.
		const listed = unfinished.slice(0, MAX_REMINDER_TASKS);
		const taskSummary = listed
			.map(
				(item) =>
					`  - [#${item.id}] ${summarizeTaskText(replaceControlCharacters(item.text).trim())} (${item.status})`,
			)
			.join("\n");
		const omitted = unfinished.length - listed.length;

		const reminder =
			`[Todo Completion Guard] You still have unfinished task(s) in your todo plan checklist:\n` +
			`${taskSummary}\n` +
			(omitted > 0 ? `  ... and ${omitted} more unfinished task(s).\n` : "") +
			`\n` +
			`Please double check your task progress:\n` +
			`1. If the work is complete, mark it with todo(action="complete", id=...).\n` +
			`2. If work was blocked or cannot proceed, explicitly mark it with todo(action="cancel", id=..., note="reason").\n` +
			`3. If remaining steps need execution, start and complete them before finishing.`;

		return {
			entries: [
				...event.entries,
				{
					type: "custom_message",
					customType: "todo-completion-guard",
					content: reminder,
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.registerTool({
		name: TODO_TOOL_NAME,
		label: "Plan Todo",
		description:
			"Record and update a task list to plan multi-step work and show progress; skip it for trivial single-step tasks. " +
			"Add one todo per concrete step before you start. Actions: list(), add(text), start(id or ids), complete(id), cancel(id, note?), clear(). " +
			"Use 'list' to read back the current checklist; it changes nothing. " +
			"Use add(text, blockedBy=[id]) when a step depends on an earlier one; such a step cannot start until the blocking task is completed. " +
			"IMPORTANT ANTI-BATCHING RULE: You cannot mark a task as 'complete' while it is still 'pending'. " +
			"You MUST start the task first via 'start', perform the concrete work, and only then call 'complete'.",
		promptSnippet: "Manage and update multi-step plan checklist with progress tracking",
		promptGuidelines: [
			"Use the todo tool to plan multi-step work; skip it for trivial single-step tasks.",
			"Add one todo per concrete step before you start working on it.",
			"Mark a task 'in_progress' when beginning it, and 'completed' as soon as it is verified.",
			"Never mark multiple pending tasks 'completed' in one turn without starting and executing them first.",
			"Never leave tasks unfinished or unaddressed before settling; if a task cannot proceed, mark it 'cancel' with a note.",
			"Call todo(action='list') to read back the checklist when you are unsure which tasks exist or what state they are in.",
			"Set blockedBy=[id] on 'add' when a step depends on an earlier step; the dependent step cannot start until the blocking task is completed.",
			"Use the optional group label (e.g. 'design') to tag a step with a phase name; it is descriptive only.",
		],
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = reduceTodo(state, {
				type: params.action as TodoAction,
				text: params.text,
				id: params.id,
				ids: params.ids,
				note: params.note,
				blockedBy: params.blockedBy,
				group: params.group,
			});

			if (result.success) {
				const changed = result.state !== state;
				state = result.state;
				// Persist every mutation as its own entry. Tool results only reach
				// the branch for direct calls; a call made through codemode returns
				// its state inside that tool's result, which replay cannot read.
				// Without this, a reload after such a call restores a stale plan.
				if (changed) pi.appendEntry(STATE_ENTRY_TYPE, { state });
				updateUI(ctx);
				return {
					// The message quotes caller-controlled task text and cancel
					// reasons; it is both model-visible and rendered by renderResult,
					// so control bytes are stripped at this boundary.
					// 'list' is the one action whose message is a multi-line
					// listing, so its line breaks are kept — the listing renders
					// one line per task by construction.
					content: [
						{
							type: "text",
							text: params.action === "list" ? plainTextMultiline(result.message) : plainText(result.message),
						},
					],
					details: { state },
				};
			}

			// Report failure (e.g. invalid transition attempt)
			return {
				isError: true,
				content: [{ type: "text", text: plainText(`Error: ${result.error ?? result.message}`) }],
				details: { state, error: result.error },
			};
		},

		renderCall(args, theme) {
			// Tool arguments are caller-controlled; strip terminal control bytes before
			// they reach the renderer.
			let line = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", String(args.action));
			if (args.text) line += ` "${replaceControlCharacters(String(args.text))}"`;
			if (args.id !== undefined) line += ` ${theme.fg("accent", `#${args.id}`)}`;
			if (Array.isArray(args.ids) && args.ids.length > 0) line += ` [${args.ids.map((id: number) => `#${id}`).join(", ")}]`;
			if (args.note) line += ` ${theme.fg("dim", `(${replaceControlCharacters(String(args.note))})`)}`;
			return new Text(line, 0, 0);
		},

		renderResult(result, _options, theme) {
			if (result.isError) {
				return new Text(theme.fg("error", result.content[0]?.type === "text" ? result.content[0].text : "Error"), 0, 0);
			}
			const text = result.content[0]?.type === "text" ? result.content[0].text : "Success";
			return new Text(theme.fg("success", "✓ ") + text, 0, 0);
		},
	});

	// The dock is the single todo UI, so collapse/expand is a slash command:
	// it works from any terminal, unlike a keypress the terminal may eat.
	pi.registerCommand("todos", {
		description: "Collapse or expand the todo dock: /todos, /todos collapse, /todos expand",
		getArgumentCompletions: (prefix: string) => {
			const keyword = prefix.trim().toLowerCase();
			return ["collapse", "expand"]
				.filter((k) => k.startsWith(keyword))
				.map((k) => ({ value: k, label: k, description: k === "collapse" ? "Hide the todo dock" : "Show the todo dock" }));
		},
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const keyword = args.trim().toLowerCase();
			if (keyword === "collapse") {
				dockCollapsed = true;
			} else if (keyword === "expand") {
				dockCollapsed = false;
			} else if (keyword === "") {
				dockCollapsed = !dockCollapsed;
			} else {
				ctx.ui.notify(`Unknown option '${args.trim()}'. Use: ${TOGGLE_COMMAND}, ${TOGGLE_COMMAND} collapse, ${TOGGLE_COMMAND} expand`, "error");
				return;
			}
			updateUI(ctx);
			ctx.ui.notify(dockCollapsed ? "Todo dock collapsed" : "Todo dock expanded", "info");
		},
	});
}
