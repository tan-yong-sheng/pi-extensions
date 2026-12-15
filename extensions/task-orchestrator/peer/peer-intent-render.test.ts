// peer-intent-render.test.ts
//
// The peer's intent in the overlay (ADR-0017): the label in the row, the
// label and the paths in the detail pane.

import { describe, expect, test } from "bun:test";
import { PeerRows, peerSectionLines, type PeerRow } from "../ui/peer-section.ts";
import { intentDetailLines, intentSuffix, renderedIntent } from "./intent-render.ts";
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

describe("an intent is rendered safe", () => {
	test("a label with a newline stays on one line", () => {
		const rendered = renderedIntent({ label: "rewriting\nthe registry" });
		expect(rendered?.label).toBe("rewriting the registry");
		expect(intentSuffix({ label: "rewriting\nthe registry" })).toBe(" intent=rewriting the registry");
	});

	test("a label with ANSI escape sequences loses them", () => {
		const rendered = renderedIntent({ label: "rewriting \u001b[31mthe registry\u001b[0m" });
		// The escape becomes a space and the run of spaces collapses, so
		// the text survives and the terminal is not driven.
		expect(rendered?.label).toBe("rewriting [31mthe registry [0m");
		expect(rendered?.label).not.toContain("\u001b");
	});

	test("a label with a bidi control loses it", () => {
		const rendered = renderedIntent({ label: "rewriting\u202Ethe registry" });
		expect(rendered?.label).toBe("rewriting the registry");
		expect(rendered?.label).not.toContain("\u202e");
	});

	test("a label that cleans away to nothing shows no intent", () => {
		expect(renderedIntent({ label: "\u001b" })).toBeUndefined();
		expect(intentSuffix({ label: "\u001b" })).toBe("");
		expect(intentDetailLines({ label: "\u001b" }, theme)).toEqual([]);
	});

	test("a path is shown verbatim, never trimmed or collapsed", () => {
		// A path is a name: trimming it or collapsing its whitespace would
		// show a file the peer did not touch.
		const rendered = renderedIntent({ label: "work", paths: ["/tmp/work/a b.ts", " /tmp/work/c.ts "] });
		expect(rendered?.paths).toEqual(["/tmp/work/a b.ts", " /tmp/work/c.ts "]);
	});

	test("a path with a control character is dropped, not rewritten", () => {
		const rendered = renderedIntent({
			label: "work",
			paths: ["/tmp/work/a.ts", "/tmp/work/b\u001b.ts", "/tmp/work/c.ts"],
		});
		expect(rendered?.paths).toEqual(["/tmp/work/a.ts", "/tmp/work/c.ts"]);
	});

	test("an over-long path is dropped, never cut", () => {
		const long = `/tmp/work/${"x".repeat(200)}.ts`;
		const rendered = renderedIntent({ label: "work", paths: [long, "/tmp/work/a.ts"] });
		expect(rendered?.paths).toEqual(["/tmp/work/a.ts"]);
	});

	test("a path list longer than the bound keeps the newest five", () => {
		const paths = Array.from({ length: 20 }, (_, index) => `/tmp/work/file-${index}.ts`);
		const rendered = renderedIntent({ label: "work", paths });
		expect(rendered?.paths).toHaveLength(5);
		expect(rendered?.paths).toEqual(paths.slice(0, 5));
	});
});
