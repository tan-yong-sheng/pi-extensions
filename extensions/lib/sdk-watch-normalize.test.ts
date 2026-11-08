import { describe, expect, test } from "bun:test";
import { normalizeContractText } from "./sdk-watch.ts";

// The contract snapshot is committed and compared across checkouts.
// checker.typeToString embeds absolute paths (typeof import("<abs>")),
// so without normalization the same SDK compared from a worktree vs the
// main checkout produces one phantom change. These pin the seam.

describe("normalizeContractText", () => {
	test("replaces the checkout root with <ROOT>", () => {
		const main = 'typeof import("/home/tys203831/.pi/agent/extensions/node_modules/typebox/build/typebox")';
		const worktree = 'typeof import("/home/tys203831/.pi/agent/extensions/.worktrees/feat-subagent-rising-stars/node_modules/typebox/build/typebox")';
		// Both checkouts normalize identically — the committed snapshot
		// compares equal wherever it is read from.
		expect(normalizeContractText(main)).toBe(normalizeContractText(worktree));
		const out = normalizeContractText(worktree);
		expect(out).not.toContain(".worktrees");
		expect(out).toContain("<ROOT>");
		expect(out).toContain("node_modules/typebox/build/typebox");
	});

	test("leaves non-path shapes untouched", () => {
		const shape = "{ input: number; output: number }  // types.d.ts";
		expect(normalizeContractText(shape)).toBe(shape);
	});

	test("is idempotent on already-normalized text", () => {
		const once = normalizeContractText('typeof import("/some/root/x")');
		expect(normalizeContractText(once)).toBe(once);
	});
});
