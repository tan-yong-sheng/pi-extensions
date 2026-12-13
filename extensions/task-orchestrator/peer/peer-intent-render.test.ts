// peer-intent-render.test.ts
//
// The peer's intent in the overlay (ADR-0017): the label in the row, the
// label and the paths in the detail pane.

import { describe, expect, test } from "bun:test";
import { PeerRows, peerSectionLines, type PeerRow } from "../ui/peer-section.ts";
import { intentSuffix } from "./intent-render.ts";
import type { PeerState } from "../peer/peer-rows.ts";

/** Identity theme: `fg(color, text)` returns text, `bold(text)` returns text. */
const theme: any = new Proxy({}, { get: (_target, prop) => (prop === "bold" ? (text: string) => text : (_color: string, text?: string) => text ?? "") });

const peer = (overrides: Partial<PeerRow> = {}): PeerRow => ({
	id: "peer-1",
	instanceId: "inst-1",
	name: "worker",
	ref: "a1b2",
	status: "busy",
	startedAt: 1_700_000_000_000,
	cwd: "/tmp/worker",
	...overrides,
});

const peerState = (rows: readonly PeerRow[]): PeerState => ({ rows: [...rows] });

describe("the peer intent in the overlay", () => {
	test("the row shows the peer's intent label", () => {
		const lines = peerSectionLines(
			[peer({ intent: { label: "rewriting the registry", paths: ["/tmp/work/a.ts"] } })],
			10,
			120,
			theme,
		);
		expect(lines[1]).toContain("rewriting the registry");
	});

	test("a peer without an intent shows nothing where the label would be", () => {
		const plain = peerSectionLines([peer()], 10, 120, theme);
		expect(plain[1]).not.toContain("intent");
	});

	test("the detail pane shows the label and the paths", async () => {
		const cache = new PeerRows(async () =>
			peerState([peer({ intent: { label: "rewriting the registry", paths: ["/tmp/work/a.ts"] } })]),
		);
		await cache.refresh();
		cache.togglePane("inst-1");
		const detail = cache.detailLines({}, 120, theme).join("\n");
		expect(detail).toContain("intent: rewriting the registry");
		expect(detail).toContain("/tmp/work/a.ts");
	});

	test("the peer listing carries the label on one line", () => {
		expect(intentSuffix({ label: "rewriting the registry" })).toBe(" intent=rewriting the registry");
	});

	test("a peer with no intent adds nothing to the listing", () => {
		expect(intentSuffix(undefined)).toBe("");
		expect(intentSuffix({ label: "" })).toBe("");
	});
});
