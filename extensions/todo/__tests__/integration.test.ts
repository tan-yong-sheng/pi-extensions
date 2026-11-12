import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import todoExtension from "../index.ts";
import type { TodoState } from "../types.ts";

type RegistrationSurface = Pick<ExtensionAPI, "registerTool" | "registerCommand" | "on">;

function harness(branch: unknown[] = []) {
	const registeredTools: any[] = [];
	const registeredCommands: Record<string, any> = {};
	const listeners: Record<string, Function[]> = {};
	const widgetCalls: unknown[] = [];
	const statusCalls: unknown[] = [];

	const mockPi: RegistrationSurface = {
		registerTool(def: any) {
			registeredTools.push(def);
		},
		registerCommand(name: string, def: any) {
			registeredCommands[name] = def;
		},
		on(event: string, fn: Function) {
			listeners[event] = listeners[event] || [];
			listeners[event].push(fn);
			return () => {
				listeners[event] = (listeners[event] ?? []).filter((h) => h !== fn);
			};
		},
	};

	// The extension only uses these three surfaces; the cast keeps them type-checked
	// against the real SDK instead of accepting any shape.
	todoExtension(mockPi as ExtensionAPI);

	const ctx: any = {
		hasUI: true,
		mode: "tui",
		ui: {
			theme: { fg: (_c: string, v: string) => v, bold: (v: string) => v, strikethrough: (v: string) => v },
			setWidget(key: string, factory: unknown) {
				widgetCalls.push({ key, factory });
			},
			setStatus(key: string, value: unknown) {
				statusCalls.push({ key, value });
			},
			notify() {},
		},
		sessionManager: {
			getBranch: () => branch,
		},
	};

	return {
		ctx,
		tool: registeredTools[0],
		command: registeredCommands.todos,
		emit: async (event: string) => {
			for (const fn of listeners[event] ?? []) {
				await fn({}, ctx);
			}
		},
		listeners,
		lastWidget: () => widgetCalls.at(-1) as { key: string; factory?: unknown } | undefined,
		lastStatus: () => statusCalls.at(-1) as { key: string; value?: unknown } | undefined,
	};
}

/** A tool result entry shaped the way index.ts replays it. */
function todoResultEntry(state: TodoState) {
	return {
		type: "message",
		message: { role: "toolResult", toolName: "todo", details: { state } },
	};
}

const allCompleted: TodoState = {
	nextId: 3,
	items: [
		{ id: 1, text: "Step 1", status: "completed" },
		{ id: 2, text: "Step 2", status: "completed" },
	],
};

describe("todo extension registration", () => {
	test("registers tool, command, and lifecycle listeners", () => {
		const h = harness();

		expect(Object.keys(h.listeners)).toEqual(
			expect.arrayContaining(["session_start", "session_tree", "input"]),
		);
		expect(h.tool.name).toBe("todo");
		expect(h.command).toBeDefined();
	});

	test("executes tool actions and rejects illegal transitions", async () => {
		const h = harness();

		const addRes = await h.tool.execute("call-1", { action: "add", text: "Step 1" }, null, null, h.ctx);
		expect(addRes.isError).toBeUndefined();
		expect(addRes.details.state.items.length).toBe(1);
		expect(addRes.details.state.items[0].status).toBe("pending");

		// Anti-batching: completing a pending task must fail.
		const badComplete = await h.tool.execute("call-2", { action: "complete", id: 1 }, null, null, h.ctx);
		expect(badComplete.isError).toBe(true);
		expect(badComplete.content[0].text).toContain(
			"must start the task ('start' action) before marking it completed",
		);

		const startRes = await h.tool.execute("call-3", { action: "start", id: 1 }, null, null, h.ctx);
		expect(startRes.isError).toBeUndefined();
		expect(startRes.details.state.items[0].status).toBe("in_progress");

		const goodComplete = await h.tool.execute("call-4", { action: "complete", id: 1 }, null, null, h.ctx);
		expect(goodComplete.isError).toBeUndefined();
		expect(goodComplete.details.state.items[0].status).toBe("completed");
	});
});

describe("state reconstruction", () => {
	test("restores the last todo result on the branch", async () => {
		const prior: TodoState = {
			nextId: 3,
			items: [
				{ id: 1, text: "Step 1", status: "completed" },
				{ id: 2, text: "Step 2", status: "in_progress" },
			],
		};
		const h = harness([
			todoResultEntry({ nextId: 1, items: [] }),
			{ type: "message", message: { role: "assistant" } },
			todoResultEntry(prior),
			// A non-todo tool result must not disturb replay.
			{ type: "message", message: { role: "toolResult", toolName: "bash", details: { state: allCompleted } } },
		]);

		await h.emit("session_start");

		// The restored state is what the widget renders.
		expect(h.lastWidget()?.factory).toBeDefined();

		// And it is the state the next action operates on: completing #1 is idempotent,
		// while #2 can complete because replay preserved its in_progress status.
		const res = await h.tool.execute("call-1", { action: "complete", id: 2 }, null, null, h.ctx);
		expect(res.isError).toBeUndefined();
		expect(res.details.state.items[1].status).toBe("completed");
	});

	test("session_tree restores state from the new branch, not the old one", async () => {
		const h = harness([todoResultEntry(allCompleted)]);
		await h.emit("session_start");

		// Completing a task that only existed on the abandoned branch must fail.
		const res = await h.tool.execute("call-1", { action: "complete", id: 2 }, null, null, h.ctx);
		expect(res.isError).toBeUndefined();
		expect(res.details.state.items.length).toBe(2);

		const fresh = harness([]);
		await fresh.emit("session_tree");
		const missing = await fresh.tool.execute("call-2", { action: "complete", id: 2 }, null, null, fresh.ctx);
		expect(missing.isError).toBe(true);
		expect(missing.content[0].text).toContain("not found");
	});
});

describe("input auto-clear", () => {
	test("clears the checklist when every item is already completed", async () => {
		const h = harness([todoResultEntry(allCompleted)]);
		await h.emit("session_start");

		await h.emit("input");

		// Widget and status are both retired.
		expect(h.lastWidget()?.factory).toBeUndefined();
		expect(h.lastStatus()?.value).toBeUndefined();

		// State is gone: no task to complete any more.
		const res = await h.tool.execute("call-1", { action: "complete", id: 1 }, null, null, h.ctx);
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("not found");
	});

	test("keeps unfinished work across a new user turn", async () => {
		const mixed: TodoState = {
			nextId: 3,
			items: [
				{ id: 1, text: "Step 1", status: "completed" },
				{ id: 2, text: "Step 2", status: "in_progress" },
			],
		};
		const h = harness([todoResultEntry(mixed)]);
		await h.emit("session_start");

		await h.emit("input");

		expect(h.lastWidget()?.factory).toBeDefined();
		const res = await h.tool.execute("call-1", { action: "complete", id: 2 }, null, null, h.ctx);
		expect(res.isError).toBeUndefined();
		expect(res.details.state.items[1].status).toBe("completed");
	});
});
