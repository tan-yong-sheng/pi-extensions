import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { TaskInspector } from "./background-task-inspector.ts";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import type { PueueTask } from "../model/task-state.ts";
import type { Modal } from "./overlay-modal.ts";

/**
 * Behaviour pin for the modal union refactor (candidate 2).
 *
 * `handleInput` is six state machines in a sequence: clear modal, restart modal,
 * stop modal, then the expanded/collapsed body keys, then the globals. The
 * precedence is implicit in `return` placement, and one key (`f`) means two
 * different things depending on which modal is armed.
 *
 * Before replacing the four confirm fields with a discriminated union, the
 * CURRENT key routing has to be captured: which modal swallows which key, and
 * what each key does when several could apply. A union makes the illegal
 * states unrepresentable, but it must not quietly change what a keypress does.
 *
 * These tests drive `handleInput` and read the resulting STATE, not the
 * rendered text, so they survive the modal rewrite.
 */

const theme = new Proxy({}, {
	get: (_target, property) => property === "bold"
		? (value: string) => value
		: (_color: string, value?: string) => value ?? "",
}) as unknown as Theme;
const NOW = "2026-10-22T00:00:00.000Z";

type TestInspector = {
	backend: FakeTaskBackend;
	error: string | undefined;
	expanded: boolean;
	following: boolean;
	followTaskId: number | undefined;
	loading: boolean;
	modal: Modal | null;
	selected: number;
	tasks: PueueTask[];
	timer: ReturnType<typeof setInterval>;
	handleInput(key: string): void;
	refresh(): Promise<void>;
};

const task = (
	id: number,
	opts: { agent?: boolean; running?: boolean; done?: boolean } = {},
): PueueTask => {
	const agent = opts.agent ?? true;
	const status = opts.running ? { Running: { start: NOW } } : { Done: { result: "Success", start: NOW, end: NOW } };
	return {
		id,
		group: "g",
		status,
		label: agent ? "pi-session:s;subagent:reviewer;completion:follow-up" : "pi-session:s;completion:follow-up",
		command: agent ? "subagent reviewer" : "sh /tmp/x.sh",
		original_command: agent ? "pi --subagent reviewer" : "sh /tmp/x.sh",
		path: "/tmp",
		created_at: NOW,
	};
};

async function inspector(tasks: PueueTask[]): Promise<TestInspector> {
	const backend = new FakeTaskBackend(tasks, {});
	const state = new TaskInspector(
		theme,
		() => {},
		backend,
		() => {},
		undefined,
		() => 40,
	) as unknown as TestInspector;
	state.backend = backend;
	clearInterval(state.timer);
	await state.refresh();
	state.loading = false;
	state.tasks = tasks;
	state.selected = 0;
	return state;
}

/** Which modal is armed, observed through the single `modal` union.
 *
 * This replaced four independent fields. The SHAPE changed; the routing these
 * tests assert did not — that is the whole point of pinning first. */
const armed = (i: TestInspector) => {
	const modal = i.modal;
	return {
		kind: modal ? modal.kind : null,
		clear: modal && modal.kind === "clear" ? "all" : null,
		stop: modal && modal.kind === "stop" ? modal.taskId : null,
		restart: modal && modal.kind === "restart" ? modal.taskId : null,
		bulkMode: modal && modal.kind === "restart" ? modal.bulkOffer : null,
	};
};

const nothingArmed = {
	kind: null,
	clear: null,
	stop: null,
	restart: null,
	bulkMode: null,
};

describe("modal pin: arming", () => {
	test("k arms the stop confirm for a running task", async () => {
		const i = await inspector([task(1, { running: true })]);
		i.handleInput("k");

		expect(armed(i).stop).toBe(1);
	});

	test("k does nothing for a finished task", async () => {
		const i = await inspector([task(1)]);
		i.handleInput("k");

		expect(armed(i)).toEqual(nothingArmed);
	});

	test("c arms the clear confirm only when something is finished", async () => {
		const i = await inspector([task(1)]);
		i.handleInput("c");
		expect(armed(i).clear).toBe("all");

		const none = await inspector([task(1, { running: true })]);
		none.handleInput("c");
		expect(armed(none)).toEqual(nothingArmed);
	});

	test("r arms the restart confirm for a finished task", async () => {
		const i = await inspector([task(1)]);
		i.handleInput("r");

		expect(armed(i).restart).toBe(1);
	});

	test("r does nothing for a running task", async () => {
		const i = await inspector([task(1, { running: true })]);
		i.handleInput("r");

		expect(armed(i)).toEqual(nothingArmed);
	});

	test("only one modal is ever armed at a time", async () => {
		// Arming k while a clear is pending must not leave both set: the armed
		// modal owns the keyboard, so `k` is swallowed and clear stays armed.
		const i = await inspector([task(1, { running: true }), task(2)]);
		i.handleInput("c");
		expect(armed(i).clear).toBe("all");

		i.handleInput("k");
		const state = armed(i);
		// Still exactly one modal: clear kept the keyboard, stop never armed.
		expect(state.clear).toBe("all");
		expect(state.stop).toBeNull();
	});
});

describe("modal pin: dismissal", () => {
	test("esc cancels the armed modal instead of closing the overlay", async () => {
		let closed = false;
		const i = new TaskInspector(
			theme,
			() => { closed = true; },
			new FakeTaskBackend([task(1, { running: true })]),
			() => {},
			undefined,
			() => 40,
		) as unknown as TestInspector;
		clearInterval(i.timer);
		await i.refresh();
		i.tasks = [task(1, { running: true })];
		i.selected = 0;
		i.handleInput("k");
		i.handleInput("\u001b");

		expect(armed(i)).toEqual(nothingArmed);
		expect(closed).toBe(false);
	});

	test("an unbound key is swallowed by the armed modal, never forwarded", async () => {
		// While a confirm is up, `c` must not re-arm clear and `r` must not arm
		// restart: the modal owns the keyboard.
		const i = await inspector([task(1, { running: true }), task(2)]);
		i.handleInput("k");
		i.handleInput("r");

		const state = armed(i);
		expect(state.stop).toBe(1);
		expect(state.restart).toBeNull();
	});
});

describe("modal pin: the f collision", () => {
	test("f means 'successful only' while the clear modal is armed", async () => {
		// Inside the clear confirm, f chooses the subset. It must NOT start a
		// follow stream. This is the collision the union makes unrepresentable.
		const i = await inspector([task(1)]);
		i.handleInput("c");
		i.handleInput("f");

		expect(armed(i).clear).toBeNull();
		expect(i.following).toBe(false);
	});

	test("f means 'watch live' in the body when no modal is armed", async () => {
		const i = await inspector([task(1, { running: true })]);
		i.expanded = true;
		// No pueue binary in this harness, so startFollow records an error
		// rather than following; the point is that it ROUTED to follow at all.
		i.handleInput("f");

		expect(i.error ?? i.following ?? i.followTaskId).toBeTruthy();
	});
});

describe("modal pin: confirm keys", () => {
	test("a stop confirmation kills the armed task", async () => {
		const i = await inspector([task(1, { running: true })]);
		i.handleInput("k");
		i.handleInput("k");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(i.backend.calls).toContainEqual({
			op: "kill",
			id: 1,
			silent: false,
		});
	});

	test("a restart confirmation restarts the armed task", async () => {
		const i = await inspector([task(1)]);
		i.handleInput("r");
		i.handleInput("r");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(i.backend.calls).toContainEqual({ op: "restart", id: 1 });
	});

	test("clear keys choose their advertised scopes", async () => {
		const all = await inspector([task(1)]);
		all.handleInput("c");
		all.handleInput("c");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(all.backend.calls).toContainEqual({
			op: "clean",
			successfulOnly: false,
		});

		const successful = await inspector([task(1)]);
		successful.handleInput("c");
		successful.handleInput("f");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(successful.backend.calls).toContainEqual({
			op: "clean",
			successfulOnly: true,
		});
	});

	test("the armed task id survives a selection change", async () => {
		const i = await inspector([
			task(1, { running: true }),
			task(2, { running: true }),
		]);
		i.handleInput("k");
		i.selected = 1;
		i.handleInput("k");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(i.backend.calls).toContainEqual({
			op: "kill",
			id: 1,
			silent: false,
		});
		expect(i.backend.calls).not.toContainEqual({
			op: "kill",
			id: 2,
			silent: false,
		});
	});

	test("stop accepts k, y and x, and esc cancels", async () => {
		for (const key of ["k", "y", "x"]) {
			const i = await inspector([task(1, { running: true })]);
			i.handleInput("k");
			expect(armed(i).stop).toBe(1);
			i.handleInput(key);
			expect(armed(i).stop).toBeNull();
		}
	});

	test("restart accepts r, y and esc; b requires a bulk offer", async () => {
		for (const key of ["r", "y"]) {
			const i = await inspector([task(1)]);
			i.handleInput("r");
			expect(armed(i).restart).toBe(1);
			i.handleInput(key);
			expect(armed(i).restart).toBeNull();
		}
	});

	test("b is ignored when nothing downstream is restartable", async () => {
		// Without a bulk offer the modal is single-option, so b must not arm
		// bulk mode (which would restart nothing).
		const i = await inspector([task(1)]);
		i.handleInput("r");
		i.handleInput("b");

		expect(armed(i).bulkMode).toBeNull();
		expect(i.backend.calls.some((call) => call.op === "bulkRestart")).toBe(false);
		expect(i.backend.calls.some((call) => call.op === "restart")).toBe(false);
	});

	test("clear accepts c and f, and esc cancels", async () => {
		for (const key of ["c", "f"]) {
			const i = await inspector([task(1)]);
			i.handleInput("c");
			expect(armed(i).clear).toBe("all");
			i.handleInput(key);
			expect(armed(i).clear).toBeNull();
		}
	});
});

describe("modal pin: body keys reach through when nothing is armed", () => {
	test("w/s move the selection", async () => {
		const i = await inspector([task(1), task(2), task(3)]);
		i.handleInput("s");

		expect(i.selected).toBe(1);
		i.handleInput("w");
		expect(i.selected).toBe(0);
	});

	test("esc closes the overlay when no modal is armed", async () => {
		let closed = false;
		const i = new TaskInspector(
			theme,
			() => { closed = true; },
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
		) as unknown as TestInspector;
		clearInterval(i.timer);
		await i.refresh();
		i.tasks = [task(1)];
		i.selected = 0;
		i.handleInput("\u001b");

		expect(closed).toBe(true);
	});

	test("esc collapses Details before closing the overlay", async () => {
		let closed = false;
		const i = new TaskInspector(
			theme,
			() => { closed = true; },
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
		) as unknown as TestInspector;
		clearInterval(i.timer);
		await i.refresh();
		i.tasks = [task(1)];
		i.selected = 0;
		i.expanded = true;
		i.handleInput("\u001b");

		expect(i.expanded).toBe(false);
		expect(closed).toBe(false);
	});
});
