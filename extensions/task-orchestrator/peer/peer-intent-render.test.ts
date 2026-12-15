// peer-intent-render.test.ts
//
// The peer's intent in the overlay (ADR-0017): the label in the row, the
// label and the paths in the detail pane.

import { describe, expect, test } from "bun:test";
import { PeerRows, peerSectionLines, type PeerRow } from "../ui/peer-section.ts";
import { intentDetailLines, intentSuffix, renderedIntent } from "./intent-render.ts";
import { INTENT_LABEL_MAX_CHARS } from "./intent.ts";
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

/** Columns for ASCII, and two per character for the wide ranges these
 * tests use. Enough to show the difference between code points and
 * terminal columns without pulling in the TUI. */
const columns = (text: string): number =>
	Array.from(text).reduce((sum, char) => sum + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uFF00-\uFF60\u{1F300}-\u{1FAFF}]/u.test(char) ? 2 : 1), 0);

/** The overlay's measuring kit, stood in by a column-accurate truncator:
 * cut on code points, but weigh each one in columns. The real one is
 * pi-tui's `truncateToWidth`, which also cuts on grapheme boundaries. */
const fit = {
	truncate(value: string, width: number, ellipsis: string): string {
		if (columns(value) <= width) return value;
		const budget = width - columns(ellipsis);
		if (budget <= 0) return "";
		const kept: string[] = [];
		let used = 0;
		for (const char of value) {
			const next = columns(char);
			if (used + next > budget) break;
			used += next;
			kept.push(char);
		}
		return `${kept.join("")}${ellipsis}`;
	},
};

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
		// The marker, not the word "intent": the row renders ` · <label>`,
		// so asserting on "intent" would pass no matter what.
		expect(plain[1]).not.toContain(" · ");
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

	test("a label with ANSI escape sequences loses them whole", () => {
		const rendered = renderedIntent({ label: "rewriting \u001b[31mthe registry\u001b[0m" });
		// The whole sequence goes, not just its ESC byte: stripping the byte
		// alone would leave "[31m" in the line the human reads. How the
		// stripping works is covered where it lives, in
		// peer/clean-line.test.ts; what matters here is that a label goes
		// through it, so the sequence cannot reach the row.
		expect(rendered?.label).toBe("rewriting the registry");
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
		expect(intentDetailLines({ label: "\u001b" }, theme, 120, fit)).toEqual([]);
	});

	test("the detail pane colors the label accent and the paths dim", () => {
		// The identity theme above returns text unchanged, so it cannot show
		// that the colors are applied at all. This one spells them out.
		const tagged = { fg: (color: string, text: string) => `<${color}>${text}</>` };
		const lines = intentDetailLines({ label: "work", paths: ["/tmp/work/a.ts"] }, tagged, 120, fit);
		expect(lines[0]).toBe("<accent> intent: work</>");
		expect(lines[1]).toBe("   <dim>/tmp/work/a.ts</>");
	});

	test("a path that cannot fit the pane is dropped, not cut", () => {
		const lines = intentDetailLines({ label: "work", paths: ["/tmp/work/a.ts"] }, theme, 12, fit);
		expect(lines.join("\n")).not.toContain("/tmp/work/a.ts");
	});

	test("an over-wide label is cut with an ellipsis", () => {
		const lines = intentDetailLines({ label: "x".repeat(120) }, theme, 20, fit);
		expect(lines[0]).toHaveLength(20);
		expect(lines[0].endsWith("…")).toBe(true);
	});

	test("the label is fitted to columns, not code points", () => {
		// Eight full-width characters are sixteen columns, so a twenty-column
		// pane cannot hold a label that is only ten code points long.
		const wide = "\u4f60".repeat(10);
		const [line] = intentDetailLines({ label: wide }, theme, 20, fit);
		expect(columns(line)).toBeLessThanOrEqual(20);
		expect(line.endsWith("…")).toBe(true);
	});

	test("a path that exactly fills the pane is kept", () => {
		// Three columns of indent plus a seventeen-column path is exactly
		// twenty: the guard must compare against the indent it emits.
		const path = `/tmp/${"x".repeat(12)}`;
		expect(columns(`   ${path}`)).toBe(20);
		const lines = intentDetailLines({ label: "work", paths: [path] }, theme, 20, fit);
		expect(lines.join("\n")).toContain(path);
	});

	test("a path one column too wide is dropped", () => {
		const path = `/tmp/${"x".repeat(13)}`;
		const lines = intentDetailLines({ label: "work", paths: [path] }, theme, 20, fit);
		expect(lines.join("\n")).not.toContain(path);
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

	test("a path list longer than the bound keeps the first five", () => {
		const paths = Array.from({ length: 20 }, (_, index) => `/tmp/work/file-${index}.ts`);
		const rendered = renderedIntent({ label: "work", paths });
		expect(rendered?.paths).toHaveLength(5);
		expect(rendered?.paths).toEqual(paths.slice(0, 5));
	});

	test("a label is cut at the cap, and one at the cap is kept whole", () => {
		const atCap = "x".repeat(INTENT_LABEL_MAX_CHARS);
		expect(renderedIntent({ label: atCap })?.label).toBe(atCap);
		expect(renderedIntent({ label: `${atCap}y` })?.label).toBe(atCap);
	});
});
