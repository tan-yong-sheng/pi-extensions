import { describe, expect, test } from "bun:test";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { UnifiedOutboxRow } from "../peer/unified-inbox.ts";

/** Identity theme: `fg(color, text)` returns text, `bold(text)` returns text. */
const theme: any = new Proxy({}, { get: (_target, prop) => (prop === "bold" ? (text: string) => text : (_color: string, text?: string) => text ?? "") });

const task = (id: number) => ({
	id,
	group: "g",
	status: { Running: {} },
	label: "pi-session:s;completion:follow-up",
	command: "echo hi",
	path: "/tmp",
	created_at: new Date().toISOString(),
});

function renderList(outbox: () => readonly UnifiedOutboxRow[]): string {
	const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, { peerOutbox: outbox });
	clearInterval(inspector.timer);
	inspector.loading = false;
	inspector.tasks = [task(1), task(2)];
	inspector.selected = 0;
	return (inspector.render(100) as string[]).join("\n");
}

function row(overrides: Partial<UnifiedOutboxRow> = {}): UnifiedOutboxRow {
	return {
		transport: "peer",
		id: "row-1",
		target: "beta",
		status: "pending",
		attempts: 2,
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

describe("session-level peer outbox section", () => {
	test("lists target, status, attempts and last error beside the task list", () => {
		const text = renderList(() => [row(), row({ id: "row-2", target: "gamma", status: "dropped", attempts: 0, lastError: "not_found: no live peer" })]);
		expect(text).toContain("Peer outbox (2)");
		expect(text).toContain("beta");
		expect(text).toContain("2 attempts");
		expect(text).toContain("not_found: no live peer");
		expect(text).toContain("gamma");
	});

	test("an empty outbox renders nothing at all", () => {
		const text = renderList(() => []);
		expect(text).not.toContain("Peer outbox");
		expect(text).toContain("#1");
	});

	test("the section still renders when the session has no tasks", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerOutbox: () => [row()],
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		const text = (inspector.render(100) as string[]).join("\n");
		expect(text).toContain("No tasks in the current session.");
		expect(text).toContain("Peer outbox (1)");
	});
});
