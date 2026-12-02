/**
 * Shared harness for the queue-steer runtime tests, split out of the upstream
 * queue-state.test.ts so every file stays under the repository file-size gate.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { CompactOptions, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, type KeyId } from "@earendil-works/pi-tui";
import queueSteerExtension from "../index.ts";
import { DeliveryQueue, QueueEditSession, type QueueLane } from "../queue-state.ts";

class MockEditor {
	private text = "";
	private autocompleteVisible = false;
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;

	setAutocompleteVisible(visible: boolean): void {
		this.autocompleteVisible = visible;
	}

	isShowingAutocomplete(): boolean {
		return this.autocompleteVisible;
	}

	getText(): string {
		return this.text;
	}

	setText(text: string): void {
		this.text = text;
		this.onChange?.(text);
	}

	handleInput(_data: string): void {}

	render(width: number): string[] {
		const border = "─".repeat(width);
		return [border, this.text.slice(0, width).padEnd(width), border];
	}

	invalidate(): void {}
}

// Created lazily and removed at process exit: this module is shared by several
// test files in one bun process, so a per-file `test.after` cleanup would delete
// the directory while later files still need it.
let defaultTestCwd: string | undefined;

function getDefaultTestCwd(): string {
	if (defaultTestCwd) return defaultTestCwd;
	defaultTestCwd = mkdtempSync(join(tmpdir(), "pi-queue-steer-default-"));
	mkdirSync(join(defaultTestCwd, ".pi"));
	writeFileSync(
		join(defaultTestCwd, ".pi", "settings.json"),
		JSON.stringify({ steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" }),
	);
	return defaultTestCwd;
}

process.on("exit", () => {
	if (defaultTestCwd) rmSync(defaultTestCwd, { recursive: true, force: true });
});

export function createHarness(options: {
	cwd?: string;
	projectTrusted?: boolean;
	commands?: SlashCommandInfo[];
	mode?: "tui" | "rpc" | "json" | "print";
	sendFailureAt?: number;
	autocompleteVisible?: boolean;
	/**
	 * User key remaps, as action id to the keys bound to it. Lets a test
	 * simulate a user putting one of Pi's message actions on a key the
	 * extension also wants.
	 */
	remappedKeys?: Record<string, KeyId[]>;
} = {}) {
	type Handler = (event: any, context: any) => any;
	const handlers = new Map<string, Handler[]>();
	const sent: Array<{ content: unknown; options: any }> = [];
	const submitted: string[] = [];
	const compactCalls: CompactOptions[] = [];
	const notifications: Array<{ message: string; level: string }> = [];
	let idle = false;
	let pending = false;
	let aborted = false;
	const createDefaultEditor = (): MockEditor => {
		const editor = new MockEditor();
		editor.setAutocompleteVisible(options.autocompleteVisible ?? false);
		editor.onSubmit = (text) => submitted.push(text);
		return editor;
	};
	type MockEditorFactory = (_tui: unknown, _theme: unknown, _keybindings: unknown) => MockEditor;
	let activeEditor = createDefaultEditor();
	let currentFactory: MockEditorFactory = () => createDefaultEditor();
	let editorInstallCount = 0;
	let widget: unknown;
	let setWidgetCalls = 0;

	const keybindings = {
		matches(data: string, action: string): boolean {
			const remapped = options.remappedKeys?.[action];
			if (remapped && remapped.some((key) => matchesKey(data, key))) return true;
			return (
				(data === "enter" && action === "tui.input.submit") ||
				(data === "alt-enter" && action === "app.message.followUp") ||
				(data === "alt-up" && action === "app.message.dequeue") ||
				(data === "escape" && action === "app.interrupt")
			);
		},
		getKeys(action: string): KeyId[] {
			const remapped = options.remappedKeys?.[action];
			if (remapped) return remapped;
			if (action === "app.message.dequeue") return ["alt+q", "alt+up"];
			if (action === "app.message.followUp") return ["alt+enter", "ctrl+q"];
			return [];
		},
	};

	const ui = {
		getEditorComponent: () => currentFactory,
		setEditorComponent(factory: MockEditorFactory) {
			editorInstallCount += 1;
			currentFactory = factory;
			activeEditor = factory({}, {}, keybindings);
		},
		getEditorText: () => activeEditor.getText(),
		setEditorText: (text: string) => activeEditor.setText(text),
		setWidget(_id: string, value: unknown) {
			widget = value;
			setWidgetCalls += 1;
		},
		notify(message: string, level: string) {
			notifications.push({ message, level });
		},
	};

	const mode = options.mode ?? "tui";
	const context = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		cwd: options.cwd ?? getDefaultTestCwd(),
		ui,
		isIdle: () => idle,
		isProjectTrusted: () => options.projectTrusted ?? true,
		hasPendingMessages: () => pending,
		abort() {
			aborted = true;
		},
		compact(compactOptions: CompactOptions = {}) {
			compactCalls.push(compactOptions);
		},
	};

	const pi = {
		on(name: string, handler: Handler) {
			const registered = handlers.get(name) ?? [];
			registered.push(handler);
			handlers.set(name, registered);
		},
		sendUserMessage(content: unknown, sendOptions?: unknown) {
			if (options.sendFailureAt === sent.length + 1) throw new Error("synthetic send failure");
			sent.push({ content, options: sendOptions });
			if (sendOptions) pending = true;
		},
		getCommands: () => options.commands ?? [],
	};

	queueSteerExtension(pi as any);

	const emit = async (name: string, event: any = {}): Promise<any[]> => {
		const results = [];
		const emittedEvent = name === "agent_end" && event.messages === undefined
			? { ...event, messages: [] }
			: event;
		for (const handler of handlers.get(name) ?? []) {
			results.push(await handler(emittedEvent, context));
		}
		return results;
	};

	return {
		emit,
		sent,
		submitted,
		compactCalls,
		notifications,
		get editor() {
			return activeEditor;
		},
		get widget() {
			return widget;
		},
		get setWidgetCalls() {
			return setWidgetCalls;
		},
		get editorInstallCount() {
			return editorInstallCount;
		},
		get editorFactory() {
			return currentFactory;
		},
		get aborted() {
			return aborted;
		},
		setIdle(value: boolean) {
			idle = value;
		},
		clearPending() {
			pending = false;
		},
		replaceEditor(editor = new MockEditor()) {
			ui.setEditorComponent(() => editor);
		},
		wrapEditorFactory() {
			const wrappedFactory = currentFactory;
			ui.setEditorComponent((tui, theme, editorKeybindings) => (
				wrappedFactory(tui, theme, editorKeybindings)
			));
		},
	};
}

export async function enqueue(
	harness: ReturnType<typeof createHarness>,
	lane: QueueLane,
	text: string,
): Promise<void> {
	await harness.emit("input", {
		source: "interactive",
		text,
		streamingBehavior: lane,
	});
}

export function renderWidget(harness: ReturnType<typeof createHarness>, width = 76): string {
	const widgetFactory = harness.widget as (tui: unknown, theme: any) => { render(width: number): string[] };
	const component = widgetFactory({}, { fg: (_color: string, text: string) => text });
	return component.render(width).join("\n");
}

export async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	assert.fail("Timed out waiting for condition");
}
