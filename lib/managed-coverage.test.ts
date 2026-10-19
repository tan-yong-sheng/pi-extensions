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

type JsonConfig = {
	entry?: unknown;
	ignorePatterns?: unknown;
	exclude?: unknown;
};

function readJson(rel: string): JsonConfig {
	const full = path.join(ROOT, rel);
	// tsconfig.generated.json is gitignored and written by the gate — it
	// can be missing (fresh checkout) or stale (earlier run). Regenerate
	// unconditionally so the pin is on current output, not gate history.
	if (rel === "tsconfig.generated.json") {
		syncGeneratedTsconfig();
	}
	return JSON.parse(fs.readFileSync(full, "utf-8")) as JsonConfig;
}

function asStringList(value: unknown): string[] {
	// Strict: a malformed entry (object, number) is a config bug, not
	// an empty list — fail loudly rather than passing on a partial scan.
	if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) {
		throw new Error(`Expected a string array in config, got: ${JSON.stringify(value)?.slice(0, 120)}`);
	}
	return value;
}

/** Config entries with glob chars are patterns, not paths — skip those. */
function isPlainPath(entry: string): boolean {
	return !/[*?[\]{}]/.test(entry);
}

/**
 * Does a config pattern cover a path? Exact match, or a flat-file glob.
 * rule.json `exclude` uses globs (e.g. `orca-*.ts`), so membership is a
 * match test, not an equality test.
 */
function matchesPattern(pattern: string, p: string): boolean {
	if (pattern === p) return true;
	if (!pattern.includes("*")) return false;
	// Flat-file glob: `*` is the only wildcard. Escape every other regex
	// metacharacter in each literal segment, then turn `*` into `.*` — so a
	// glob like `foo+*.ts` keeps its `+` literal instead of reading it as a
	// quantifier. METACHARS is a plain string (not a regex character class),
	// so there is no class-escaping ambiguity.
	const METACHARS = "\\.+?^${}()|[]";
	const escapeSegment = (seg: string): string =>
		seg.split("").map((c) => (METACHARS.includes(c) ? "\\" + c : c)).join("");
	const re = pattern.split("*").map(escapeSegment).join(".*");
	return new RegExp("^" + re + "$").test(p);
}

describe("managed-file config coverage (retro #1+#2)", () => {
	test("every MANAGED_BY_THIRD_PARTY path is covered by fallowrc + generated tsconfig", () => {
		const fallowrc = readJson(".fallowrc.json");
		const generated = readJson("tsconfig.generated.json");
		const fallowListed: string[] = [...asStringList(fallowrc.entry), ...asStringList(fallowrc.ignorePatterns)];
		const uncovered = MANAGED_BY_THIRD_PARTY.map((m) => m.path).filter(
			(p) => !fallowListed.includes(p),
		);
		expect(uncovered).toEqual([]);
		const tsExcluded = asStringList(generated.exclude);
		const tsUncovered = MANAGED_BY_THIRD_PARTY.map((m) => m.path).filter(
			(p) => !tsExcluded.includes(p),
		);
		expect(tsUncovered).toEqual([]);
	});

	test("every MANAGED_BY_THIRD_PARTY path is excluded from ocr review (rule.json)", () => {
		const ocr = readJson(".opencodereview/rule.json");
		const patterns = asStringList(ocr.exclude);
		const uncovered = MANAGED_BY_THIRD_PARTY.map((m) => m.path).filter(
			(p) => !patterns.some((pat) => matchesPattern(pat, p)),
		);
		expect(uncovered).toEqual([]);
	});

	test("matchesPattern treats glob metacharacters as literals", () => {
		expect(matchesPattern("foo+*.ts", "foo+bar.ts")).toBe(true);
		expect(matchesPattern("foo+*.ts", "fooxbar.ts")).toBe(false);
		expect(matchesPattern("a.b*.ts", "aXb.ts")).toBe(false);
		expect(matchesPattern("a.b*.ts", "a.b-c.ts")).toBe(true);
		expect(matchesPattern("x|y*.ts", "x|y2.ts")).toBe(true);
	});

	test("every managed path and every plain config path resolves on disk", () => {
		const fallowrc = readJson(".fallowrc.json");
		const generated = readJson("tsconfig.generated.json");
		const ocr = readJson(".opencodereview/rule.json");
		const candidates = [
			...MANAGED_BY_THIRD_PARTY.map((m) => m.path),
			...asStringList(fallowrc.entry).filter(isPlainPath),
			...asStringList(fallowrc.ignorePatterns).filter(isPlainPath),
			...asStringList(generated.exclude).filter(isPlainPath),
			...asStringList(ocr.exclude).filter(isPlainPath),
		];
		const missing = [...new Set(candidates)].filter(
			(p) => !fs.existsSync(path.join(ROOT, p)),
		);
		expect(missing).toEqual([]);
	});
});
