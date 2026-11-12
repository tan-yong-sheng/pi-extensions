import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { TodoItem, TodoState } from "./types.ts";
import { formatDockItem } from "./dock-view.ts";

export class TodoOverlayComponent implements Component {
	private state: TodoState;
	private theme: Theme;
	private onClose: () => void;
	private selectedIndex = 0;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(state: TodoState, theme: Theme, onClose: () => void) {
		this.state = state;
		this.theme = theme;
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data.toLowerCase() === "q") {
			this.onClose();
			return;
		}

		if (matchesKey(data, "up") || data === "k") {
			if (this.selectedIndex > 0) {
				this.selectedIndex--;
				this.invalidate();
			}
			return;
		}

		if (matchesKey(data, "down") || data === "j") {
			if (this.selectedIndex < this.state.items.length - 1) {
				this.selectedIndex++;
				this.invalidate();
			}
			return;
		}
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) {
			return this.cachedLines;
		}

		const th = this.theme;
		const lines: string[] = [];

		lines.push("");
		const title = th.fg("accent", " Plan / Task Checklist ");
		const headerLine = th.fg("borderMuted", "───") + title + th.fg("borderMuted", "─".repeat(Math.max(0, width - 25)));
		lines.push(truncateToWidth(headerLine, width));
		lines.push("");

		if (this.state.items.length === 0) {
			lines.push(truncateToWidth(`  ${th.fg("dim", "No tasks in the plan yet.")}`, width));
			lines.push(truncateToWidth(`  ${th.fg("dim", "The agent will add tasks using the 'todo' tool.")}`, width));
		} else {
			const done = this.state.items.filter((t) => t.status === "completed").length;
			const total = this.state.items.length;
			lines.push(truncateToWidth(`  ${th.fg("muted", `Progress: ${done}/${total} tasks completed`)}`, width));
			lines.push("");

			this.state.items.forEach((item, idx) => {
				const isSelected = idx === this.selectedIndex;
				const cursor = isSelected ? th.fg("accent", "▶ ") : "  ";
				const baseLine = formatDockItem(item, th, width - 2);
				lines.push(truncateToWidth(`${cursor}${baseLine.trimStart()}`, width));
			});
		}

		lines.push("");
		lines.push(truncateToWidth(`  ${th.fg("dim", "Press Escape or 'q' to close")}`, width));
		lines.push("");

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}
