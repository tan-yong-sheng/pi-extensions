import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { renderDockLines } from "./dock-view.ts";
import { TodoOverlayComponent } from "./overlay.ts";
import { reduceTodo } from "./reducer.ts";
import { isTodoState } from "./state.ts";
import type { TodoAction, TodoState } from "./types.ts";

const TODO_TOOL_NAME = "todo";
const WIDGET_KEY = "todo-dock";
const STATUS_KEY = "todo";
/** Custom entry type carrying a checklist reset that has no tool result of its own. */
const CLEAR_ENTRY_TYPE = "todo-clear";

const EMPTY_STATE: TodoState = { items: [], nextId: 1 };

const TodoParams = Type.Object({
	action: StringEnum(["add", "start", "complete", "cancel", "clear"] as const),
	text: Type.Optional(Type.String({ description: "Task description (required for 'add')" })),
	id: Type.Optional(Type.Number({ description: "Target task ID (for 'start', 'complete', 'cancel')" })),
	ids: Type.Optional(Type.Array(Type.Number(), { description: "Optional batch of task IDs for 'start'" })),
});

export default function todoExtension(pi: ExtensionAPI): void {
	let state: TodoState = { items: [], nextId: 1 };
	let dockCollapsed = false;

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
						renderDockLines(state, theme, width, { collapsed: dockCollapsed }) ?? [],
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
	 * Both sources are untrusted: a persisted snapshot may predate a schema
	 * change or be malformed, so each one is validated before it is applied.
	 */
	const reconstructState = (ctx: ExtensionContext) => {
		state = EMPTY_STATE;

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom") {
				if (entry.customType === CLEAR_ENTRY_TYPE) state = EMPTY_STATE;
				continue;
			}
			if (entry.type !== "message") continue;

			const msg = entry.message;
			if (msg.role !== "toolResult" || msg.toolName !== TODO_TOOL_NAME) continue;

			const snapshot = (msg.details as { state?: unknown } | undefined)?.state;
			if (isTodoState(snapshot)) {
				state = snapshot;
			}
		}

		updateUI(ctx);
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	// Auto-clear checklist when all items are completed before starting a new user turn
	pi.on("input", async (_event, ctx) => {
		if (state.items.length > 0 && state.items.every((item) => item.status === "completed")) {
			state = EMPTY_STATE;
			// Persist the reset so a later session_tree replay cannot resurrect it.
			pi.appendEntry(CLEAR_ENTRY_TYPE, {});
			updateUI(ctx);
		}
		return { action: "continue" };
	});

	pi.registerTool({
		name: TODO_TOOL_NAME,
		label: "Plan Todo",
		description:
			"Record and update a task list to plan multi-step work and show progress; skip it for trivial single-step tasks. " +
			"Add one todo per concrete step before you start. Actions: add(text), start(id or ids), complete(id), cancel(id), clear(). " +
			"IMPORTANT ANTI-BATCHING RULE: You cannot mark a task as 'complete' while it is still 'pending'. " +
			"You MUST start the task first via 'start', perform the concrete work, and only then call 'complete'.",
		promptSnippet: "Manage and update multi-step plan checklist with progress tracking",
		promptGuidelines: [
			"Use the todo tool to plan multi-step work; skip it for trivial single-step tasks.",
			"Add one todo per concrete step before you start working on it.",
			"Mark a task 'in_progress' when beginning it, and 'completed' as soon as it is verified.",
			"Never mark multiple pending tasks 'completed' in one turn without starting and executing them first.",
		],
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = reduceTodo(state, {
				type: params.action as TodoAction,
				text: params.text,
				id: params.id,
				ids: params.ids,
			});

			if (result.success) {
				state = result.state;
				updateUI(ctx);
				return {
					content: [{ type: "text", text: result.message }],
					details: { state },
				};
			}

			// Report failure (e.g. invalid transition attempt)
			return {
				isError: true,
				content: [{ type: "text", text: `Error: ${result.error ?? result.message}` }],
				details: { state, error: result.error },
			};
		},

		renderCall(args, theme) {
			let line = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", String(args.action));
			if (args.text) line += ` "${String(args.text)}"`;
			if (args.id !== undefined) line += ` ${theme.fg("accent", `#${args.id}`)}`;
			if (Array.isArray(args.ids) && args.ids.length > 0) line += ` [${args.ids.map((id: number) => `#${id}`).join(", ")}]`;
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

	// Toggle dock panel expansion via shortcut or command
	pi.registerCommand("todos", {
		description: "View or manage plan checklist overlay (/todos toggle to collapse/expand dock)",
		handler: async (args, ctx) => {
			if (args.trim() === "toggle") {
				dockCollapsed = !dockCollapsed;
				updateUI(ctx);
				ctx.ui.notify(dockCollapsed ? "Todo dock collapsed" : "Todo dock expanded", "info");
				return;
			}

			if (args.trim() === "clear") {
				state = EMPTY_STATE;
				// Persist the reset: without this, the next session_tree replay would
				// resurrect the tasks from the last tool result on the branch.
				pi.appendEntry(CLEAR_ENTRY_TYPE, {});
				updateUI(ctx);
				ctx.ui.notify("Todo list cleared", "info");
				return;
			}

			if (ctx.mode !== "tui") {
				ctx.ui.notify("/todos requires interactive TUI mode", "error");
				return;
			}

			await ctx.ui.custom<void>((_tui, theme, _kb, done) => {
				return new TodoOverlayComponent(state, theme, () => done());
			});
		},
	});
}
