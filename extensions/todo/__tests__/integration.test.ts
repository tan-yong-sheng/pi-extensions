import { describe, expect, test } from "bun:test";
import todoExtension from "../index.ts";

describe("todo extension registration", () => {
	test("registers tool, command, and lifecycle listeners", () => {
		const registeredTools: any[] = [];
		const registeredCommands: Record<string, any> = {};
		const listeners: Record<string, Function[]> = {};

		const mockPi: any = {
			registerTool(def: any) {
				registeredTools.push(def);
			},
			registerCommand(name: string, def: any) {
				registeredCommands[name] = def;
			},
			on(event: string, fn: Function) {
				listeners[event] = listeners[event] || [];
				listeners[event].push(fn);
			},
		};

		todoExtension(mockPi);

		expect(registeredTools.length).toBe(1);
		expect(registeredTools[0].name).toBe("todo");
		expect(registeredCommands.todos).toBeDefined();
		expect(listeners.session_start).toBeDefined();
		expect(listeners.session_tree).toBeDefined();
	});

	test("executes tool actions and rejects illegal transitions", async () => {
		let toolDef: any;
		const mockPi: any = {
			registerTool(def: any) {
				toolDef = def;
			},
			registerCommand() {},
			on() {},
		};

		todoExtension(mockPi);

		const fakeCtx: any = {
			hasUI: false,
			ui: {
				setWidget() {},
				setStatus() {},
			},
			sessionManager: {
				getBranch: () => [],
			},
		};

		// 1. Add task
		const addRes = await toolDef.execute("call-1", { action: "add", text: "Step 1" }, null, null, fakeCtx);
		expect(addRes.isError).toBeUndefined();
		expect(addRes.details.state.items.length).toBe(1);
		expect(addRes.details.state.items[0].status).toBe("pending");

		// 2. Anti-batching test: try to complete pending task directly
		const badComplete = await toolDef.execute("call-2", { action: "complete", id: 1 }, null, null, fakeCtx);
		expect(badComplete.isError).toBe(true);
		expect(badComplete.content[0].text).toContain("must start the task ('start' action) before marking it completed");

		// 3. Start task
		const startRes = await toolDef.execute("call-3", { action: "start", id: 1 }, null, null, fakeCtx);
		expect(startRes.isError).toBeUndefined();
		expect(startRes.details.state.items[0].status).toBe("in_progress");

		// 4. Now complete succeeds
		const goodComplete = await toolDef.execute("call-4", { action: "complete", id: 1 }, null, null, fakeCtx);
		expect(goodComplete.isError).toBeUndefined();
		expect(goodComplete.details.state.items[0].status).toBe("completed");
	});
});
