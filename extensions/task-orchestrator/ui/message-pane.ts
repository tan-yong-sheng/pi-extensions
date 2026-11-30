import { matchesKey } from "@earendil-works/pi-tui";
import { messageRows, type MessageRow, type PeerMessages } from "./message-section.ts";

/**
 * The Messages pseudo-row and its pane: focus, selection, scroll.
 *
 * The task list and the message pane are separate concerns, so the pane keeps
 * its own state here instead of on the inspector. The inspector decides WHEN
 * the pane is open; this class decides what a key means while it is.
 */
export class MessagePane {
	/** True while the Messages row is the focused row of the list. */
	focused = false;
	/** Which message the pane has selected, by `MessageRow.id`. */
	selectedId: string | undefined;
	/** The row the pane opened on. Until the reader moves, this - not the
	 * newest arrival - is what the body shows. */
	private pinnedId: string | undefined;
	/** Scroll offset into the message pane, in rows. */
	scroll = 0;
	/** Body rows the detail window showed on the last render; the pane reads
	 * it to keep the selection inside the window. */
	capacity = 0;

	constructor(private readonly messages: () => PeerMessages) {}

	/** The merged in/out list, newest first. */
	rows(): MessageRow[] {
		return messageRows(this.messages());
	}

	/** Whether the Messages row exists at all: it needs a message to show. */
	hasMessages(): boolean {
		return this.rows().length > 0;
	}

	/** The selected message, or the newest one when nothing is selected yet. */
	selected(): MessageRow | null {
		const rows = this.rows();
		const chosen = this.selectedId === undefined
			? undefined
			: rows.find((row) => row.id === this.selectedId);
		if (chosen) return chosen;
		// Nothing chosen yet: keep showing the row the pane opened on, so a
		// new arrival does not swap the body under the reader.
		if (this.pinnedId !== undefined) {
			const pinned = rows.find((row) => row.id === this.pinnedId);
			if (pinned) return pinned;
		}
		const first = rows[0] ?? null;
		if (first) this.pinnedId = first.id;
		return first;
	}

	/** Move the selection through the list, keeping it inside the window. */
	move(delta: number): boolean {
		const rows = this.rows();
		if (rows.length === 0) return false;
		const at = rows.findIndex((row) => row.id === (this.selectedId ?? this.pinnedId));
		const next = Math.min(Math.max(0, (at < 0 ? 0 : at) + delta), rows.length - 1);
		this.selectedId = rows[next]!.id;
		// Keep the selected row inside the pane window instead of jumping back
		// to the top on every move. The pane body is the message list followed
		// by the selected body, so the selected list row sits at body index
		// `next`.
		if (this.capacity > 0) {
			if (next < this.scroll) this.scroll = next;
			else if (next >= this.scroll + this.capacity) this.scroll = next - this.capacity + 1;
		}
		return true;
	}

	/** Scroll the pane body by `delta` rows, never past the top. */
	scrollBy(delta: number): void {
		this.scroll = Math.max(0, this.scroll + delta);
	}

	/** Jump to the very top of the pane body. */
	toTop(): void {
		this.scroll = 0;
	}

	/** Jump to the very bottom of the pane body. */
	toBottom(): void {
		this.scroll = Number.MAX_SAFE_INTEGER;
	}

	/** Forget the scroll position, keeping the selection. */
	resetScroll(): void {
		this.scroll = 0;
	}

	/** Forget the selection too: the pane is closing. */
	clearSelection(): void {
		this.selectedId = undefined;
		this.pinnedId = undefined;
	}

	/**
	 * Handle one key while the pane owns the keyboard.
	 *
	 * `handled` says the pane consumed the key: the task keys (k/r/o/f, tab
	 * groups) stay out of the way until the pane closes. `changed` says the
	 * pane moved, so only then is a re-render worth asking for.
	 */
	handleKey(data: string): { handled: boolean; changed: boolean } {
		const rows = this.rows();
		if (rows.length === 0) return { handled: false, changed: false };
		// w/s move the selection through the merged in/out list, and the body
		// pane shows the selected message.
		const delta = matchesKey(data, "up") || data === "w" || data === "W" ? -1
			: matchesKey(data, "down") || data === "s" || data === "S" ? 1 : 0;
		let changed = false;
		if (delta !== 0) changed = this.move(delta);
		// The pane owns the keyboard, so it needs the same scroll keys the
		// Details body has - without them a long history or body is
		// unreachable once the list fills the window.
		if (matchesKey(data, "pageUp")) {
			this.scrollBy(-8);
			return { handled: true, changed: true };
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollBy(8);
			return { handled: true, changed: true };
		}
		if (matchesKey(data, "home")) {
			this.toTop();
			return { handled: true, changed: true };
		}
		if (matchesKey(data, "end")) {
			this.toBottom();
			return { handled: true, changed: true };
		}
		// Enter is not the pane's: it falls through so the inspector can close
		// the pane (its Messages toggle listens for return/enter).
		return { handled: !matchesKey(data, "return"), changed };
	}
}
