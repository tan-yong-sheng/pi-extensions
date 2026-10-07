import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MANAGED_PATHS } from "./managed.ts";

// Retro #3: the "plain text" rule (CODING_STANDARDS.md §6) is enforced
// here, mechanically. UTF-8 glyphs are allowed; control bytes, ANSI
// escapes, and `\uXXXX` escapes for printable glyphs are not — the mixed
// representations (real bytes vs escapes) broke `edit` oldText matching,
// and control bytes make git treat the file as binary (unreviewable).

const ROOT = path.resolve(import.meta.dir, "..");

function walk(dir: string, rel: string, out: string[] = []): string[] {
	for (const entry of fs.readdirSync(dir)) {
		if (entry === "node_modules" || entry === ".git" || entry === ".lavish") continue;
		const full = path.join(dir, entry);
		const relFull = rel === "" ? entry : `${rel}/${entry}`;
		// Third-party-managed files (managed.ts) are owned upstream —
		// never our hygiene burden (e.g. orca braille escapes).
		if (MANAGED_PATHS.has(entry) || MANAGED_PATHS.has(relFull)) continue;
		if (fs.statSync(full).isDirectory()) walk(full, relFull, out);
		else if (entry.endsWith(".ts")) out.push(relFull);
	}
	return out;
}

function stripCommentsAndStrings(line: string): { code: string; strings: string[] } {
	// Crude but sufficient: strip // comments, collect quoted spans.
	const code = line.split("//")[0] ?? "";
	const strings: string[] = [];
	for (const m of code.matchAll(/(`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)) {
		strings.push(m[0]);
	}
	return { code, strings };
}

describe("plain-text source hygiene (retro #3)", () => {
	test("no control bytes or ANSI escapes in .ts sources (fixtures excluded)", () => {
		const bad: string[] = [];
		for (const rel of walk(ROOT, "")) {
			// Test fixtures deliberately embed hostile bytes (ANSI) to
			// prove the strippers work — the rule binds prod strings.
			if (rel.endsWith(".test.ts")) continue;
			const src = fs.readFileSync(path.join(ROOT, rel), "utf-8");
			src.split("\n").forEach((ln, i) => {
				// Allow tab + newline only; NUL would already break readFileSync as text.
				// eslint-disable-next-line no-control-regex
				if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(ln) || /\x1b\[/.test(ln)) {
					bad.push(`${rel}:${i + 1}`);
				}
			});
		}
		expect(bad).toEqual([]);
	});

	test("no \\\\uXXXX escapes for printable glyphs (use real UTF-8 bytes)", () => {
		const bad: string[] = [];
		for (const rel of walk(ROOT, "")) {
			if (rel.endsWith(".test.ts")) continue;
			const src = fs.readFileSync(path.join(ROOT, rel), "utf-8");
			src.split("\n").forEach((ln, i) => {
				const { strings } = stripCommentsAndStrings(ln);
				for (const s of strings) {
					// \n, \t, \" etc. are fine; \uXXXX for a printable char is not.
					if (/\\u[0-9a-fA-F]{4}/.test(s)) bad.push(`${rel}:${i + 1}`);
				}
			});
		}
		expect(bad).toEqual([]);
	});
});
