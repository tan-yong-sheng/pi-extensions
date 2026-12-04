import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

// Config drift guard.
//
// Pi loads extensions by convention, so a file missing from
// `.fallowrc.json` `entry` is reported as unused and `fallow fix` would
// delete it. A stale config path rots silently: nothing fails until
// someone runs `fallow fix` and loses a working extension. This test pins
// both directions — every plain (non-glob) config path resolves on disk.
//
// The `ocr` side is repo-root-relative: `ocr` resolves its project rule at
// `<git-root>/.opencodereview/rule.json` and nowhere else, while every
// other config here is extensions-relative.

const ROOT = path.resolve(import.meta.dir, "..");
const REPO_ROOT = path.resolve(ROOT, "..");
const OCR_RULE = "../.opencodereview/rule.json";

type JsonConfig = {
	entry?: unknown;
	ignorePatterns?: unknown;
	exclude?: unknown;
};

function readJson(rel: string): JsonConfig {
	const full = path.join(ROOT, rel);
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

/** Config entries with glob chars are patterns, not paths. */
function isPlainPath(entry: string): boolean {
	return !/[*?[\]{}]/.test(entry);
}

describe("config coverage", () => {
	test("every plain config path resolves on disk", () => {
		const fallowrc = readJson(".fallowrc.json");
		const candidates = [
			...asStringList(fallowrc.entry).filter(isPlainPath),
			...asStringList(fallowrc.ignorePatterns).filter(isPlainPath),
		];
		const missing = [...new Set(candidates)].filter(
			(p) => !fs.existsSync(path.join(ROOT, p)),
		);
		// rule.json entries are repo-root-relative, so they resolve from there.
		const ocr = readJson(OCR_RULE);
		const ocrMissing = [...new Set(asStringList(ocr.exclude).filter(isPlainPath))].filter(
			(p) => !fs.existsSync(path.join(REPO_ROOT, p)),
		);
		expect(missing).toEqual([]);
		expect(ocrMissing).toEqual([]);
	});
});
