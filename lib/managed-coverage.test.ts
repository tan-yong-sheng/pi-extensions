import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MANAGED_BY_THIRD_PARTY, syncGeneratedTsconfig } from "./managed.ts";

// Retro #1+#2: `MANAGED_BY_THIRD_PARTY` is the only place a
// third-party-managed path is registered, but Pi loads extensions by
// convention — a managed file missing from `.fallowrc.json` is reported
// as unused and `fallow fix` would delete it (this caught
// `nono-sandbox.ts`), and a stale config path (this caught `rtk.ts` /
// `web-browser/`) rots silently. This test pins both directions:
// every managed path is covered, and every listed config path resolves.

const ROOT = path.resolve(import.meta.dir, "..");

function readJson(rel: string): any {
	const full = path.join(ROOT, rel);
	// tsconfig.generated.json is gitignored and written by the gate — a
	// fresh checkout may not have it until `bun run validate` runs.
	// Regenerate rather than fail: the pin is on the content, not the run order.
	if (rel === "tsconfig.generated.json" && !fs.existsSync(full)) {
		syncGeneratedTsconfig();
	}
	return JSON.parse(fs.readFileSync(full, "utf-8"));
}

/** Config entries with glob chars are patterns, not paths — skip those. */
function isPlainPath(entry: string): boolean {
	return !/[*?[\]{}]/.test(entry);
}

describe("managed-file config coverage (retro #1+#2)", () => {
	test("every MANAGED_BY_THIRD_PARTY path is covered by fallowrc + generated tsconfig", () => {
		const fallowrc = readJson(".fallowrc.json");
		const generated = readJson("tsconfig.generated.json");
		const fallowListed: string[] = [...fallowrc.entry, ...fallowrc.ignorePatterns];
		const uncovered = MANAGED_BY_THIRD_PARTY.map((m) => m.path).filter(
			(p) => !fallowListed.includes(p),
		);
		expect(uncovered).toEqual([]);
		const tsExcluded: string[] = generated.exclude;
		const tsUncovered = MANAGED_BY_THIRD_PARTY.map((m) => m.path).filter(
			(p) => !tsExcluded.includes(p),
		);
		expect(tsUncovered).toEqual([]);
	});

	test("every managed path and every plain config path resolves on disk", () => {
		const fallowrc = readJson(".fallowrc.json");
		const generated = readJson("tsconfig.generated.json");
		const candidates = [
			...MANAGED_BY_THIRD_PARTY.map((m) => m.path),
			...fallowrc.entry.filter(isPlainPath),
			...fallowrc.ignorePatterns.filter(isPlainPath),
			...generated.exclude.filter(isPlainPath),
		];
		const missing = [...new Set(candidates)].filter(
			(p) => !fs.existsSync(path.join(ROOT, p)),
		);
		expect(missing).toEqual([]);
	});
});
