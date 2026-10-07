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

/** String-aware line splitter: collects quoted spans first, so a `//`
 * inside a string (e.g. `"https://host/\u2192"`) is never mistaken for
 * a comment start. Returns the string spans plus the code with strings
 * blanked (comments stripped only outside strings). */
function stripCommentsAndStrings(line: string): { code: string; strings: string[] } {
	const strings: string[] = [];
	let code = "";
	let i = 0;
	const n = line.length;
	while (i < n) {
		const ch = line[i]!;
		// Line comment starts only outside a string.
		if (ch === "/" && line[i + 1] === "/") break;
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
		let j = i + 1;
			while (j < n) {
				if (line[j] === "\\") { j += 2; continue; }
				if (line[j] === quote) break;
				// Template placeholders span ${...} — stop the span
				// at the brace; the rest scans as code on this pass.
				if (quote === "`" && line[j] === "$" && line[j + 1] === "{") break;
				j++;
			}
			strings.push(line.slice(i, j + 1));
			code += " ".repeat(j + 1 - i);
			i = j + 1;
			continue;
		}
		code += ch;
		i++;
	}
	return { code, strings };
}

/** True when a \uXXXX escape at offset `at` names a printable glyph:
 * those must be written as real UTF-8 bytes so `edit` oldText matches
 * literally. Control escapes (\u0000-\u001F, \u007F-\u009F) and lone
 * surrogate halves (\uD800-\uDFFF, incl. regex ranges and the
 * surrogate-pair guard) are legitimate and pass. Surrogate *pairs*
 * (\uD83D\uDE00 — an adjacent high+low pair) encode astral glyphs
 * like emoji and pass too. */
function isBannedEscape(s: string, at: number): boolean {
	const hex = s.slice(at + 2, at + 6);
	const cp = parseInt(hex, 16);
	if (Number.isNaN(cp)) return false;
	if (cp >= 0xd800 && cp <= 0xdbff) {
		// High surrogate: banned only when not followed by a low half.
		const rest = s.slice(at + 6);
		return !/^\\u[dD][c-fC-F][0-9a-fA-F]{2}/.test(rest);
	}
	if (cp >= 0xdc00 && cp <= 0xdfff) return false; // low half of a pair
	if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return false; // controls
	return true;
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
				for (const str of strings) {
					// \n, \t, \" etc. are fine; only \uXXXX for a
					// printable char is banned (controls + surrogate
					// pairs pass — see isBannedEscape).
					for (const m of str.matchAll(/\\u[0-9a-fA-F]{4}/g)) {
						if (isBannedEscape(str, m.index!)) {
							bad.push(`${rel}:${i + 1}: ${m[0]}`);
							break;
						}
					}
				}
			});
		}
		expect(bad).toEqual([]);
	});
});
