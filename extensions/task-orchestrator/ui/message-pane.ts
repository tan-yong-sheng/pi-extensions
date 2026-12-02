import { messageRows, type MessageRow, type PeerMessages } from "./message-section.ts";

/**
 * The Messages selection: which message row is focused and which one the pane
 * shows the body of.
 *
 * The list rows live in the document (one per message, under the `Messages`
 * header); this class only tracks the selection the inspector maps the cursor
 * onto. Scrolling the body reuses the Details pane's scroll state, so there is
 * no second scroll position here.
 */
export class MessagePane {
	/** True while a Messages row is the focused row of the list. */
	focused = false;
	/** Which message the pane has selected, by `MessageRow.id`. */
	selectedId: string | undefined;
	/** The row the pane opened on. Until the reader moves, this - not the
	 * newest arrival - is what the body shows. */
	private pinnedId: string | undefined;

	constructor(private readonly messages: () => PeerMessages) {}

	/** The merged in/out list, newest first. */
	rows(): MessageRow[] {
		return messageRows(this.messages());
	}

	/** Whether the Messages section exists at all: it needs a message to show. */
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

	/** Forget the selection: the pane is closing. */
	clearSelection(): void {
		this.selectedId = undefined;
		this.pinnedId = undefined;
	}
}
