import { describe, expect, test } from "bun:test";
import { shellQuote } from "./shell-quote.ts";

describe("shellQuote", () => {
	test("leaves an ordinary word untouched", () => {
		expect(shellQuote("feat")).toBe("feat");
		expect(shellQuote("task-1")).toBe("task-1");
		expect(shellQuote(".worktrees/feat")).toBe(".worktrees/feat");
	});

	test("quotes a word a shell would act on", () => {
		// Git refnames admit these: `check-ref-format` forbids spaces, `~`,
		// `^`, `:`, `?`, `*`, `[` and control bytes, but not `;`, `$`, `&`
		// or a quote. An unquoted name would run as a second command.
		expect(shellQuote("feat;rm -rf x")).toBe("'feat;rm -rf x'");
		expect(shellQuote("$HOME")).toBe("'$HOME'");
		expect(shellQuote("a b")).toBe("'a b'");
	});

	test("escapes an embedded single quote the POSIX way", () => {
		expect(shellQuote("foo'bar")).toBe("'foo'\\''bar'");
	});

	test("quotes the empty word and a word ending in a newline", () => {
		// The empty word would vanish from an unquoted command. A trailing
		// newline passes JavaScript's `$` anchor, so the safe-word check
		// looks for an unsafe character rather than matching a safe one.
		expect(shellQuote("")).toBe("''");
		expect(shellQuote("feat\n")).toBe("'feat\n'");
		expect(shellQuote("feat\nrm -rf x")).toBe("'feat\nrm -rf x'");
	});
});
