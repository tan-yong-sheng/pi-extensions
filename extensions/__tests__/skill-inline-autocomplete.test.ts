import { describe, expect, test } from "bun:test";
import {
	createProvider,
	extractPrefix,
	isLeadingSlashToken,
	isPathShapedSlashToken,
	type SkillEntry,
} from "../skill-inline-autocomplete.ts";
import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";

const SKILLS: SkillEntry[] = [
	{ name: "review", description: "Review code" },
	{ name: "research", description: "Deep research" },
	{ name: "summarize", description: "Summarize text" },
];

const OPTS = { signal: new AbortController().signal };

/** A `current` provider that records delegation and returns canned items. */
function fakeCurrent(result: AutocompleteSuggestions | null = { items: [{ value: "/x", label: "x" }], prefix: "/x" }) {
	const calls: { force?: boolean }[] = [];
	const provider: AutocompleteProvider = {
		async getSuggestions(_lines, _cursorLine, _cursorCol, options) {
			calls.push({ force: options.force });
			return result;
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const line = lines[cursorLine] ?? "";
			const head = line.slice(0, cursorCol - prefix.length);
			const tail = line.slice(cursorCol);
			const newLine = head + item.value + tail;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;
			return { lines: newLines, cursorLine, cursorCol: head.length + item.value.length };
		},
	};
	return { provider, calls };
}

function providerWith(result?: AutocompleteSuggestions | null) {
	const { provider, calls } = fakeCurrent(result);
	return { provider: createProvider(provider, () => SKILLS), calls };
}

describe("extractPrefix", () => {
	test("returns the trailing slash token", () => {
		expect(extractPrefix("fix this /rev")).toBe("/rev");
		expect(extractPrefix("see (/sk")).toBe("/sk");
	});

	test("undefined for non-slash tokens and bare prose", () => {
		expect(extractPrefix("fix this")).toBeUndefined();
		expect(extractPrefix("a / b")).toBeUndefined();
		expect(extractPrefix("a /")).toBe("/");
		expect(extractPrefix("")).toBeUndefined();
	});
});

describe("isLeadingSlashToken", () => {
	test("line-0 first slash token is command context", () => {
		expect(isLeadingSlashToken(0, "/rev")).toBe(true);
		expect(isLeadingSlashToken(0, "  /rev")).toBe(true);
		expect(isLeadingSlashToken(0, "/")).toBe(true);
	});

	test("later tokens on line 0 are inline", () => {
		expect(isLeadingSlashToken(0, "/loop fix /rev")).toBe(false);
		expect(isLeadingSlashToken(0, "/loop /rev")).toBe(false);
		expect(isLeadingSlashToken(0, "fix /rev")).toBe(false);
	});

	test("non-zero lines are never command context", () => {
		expect(isLeadingSlashToken(1, "/rev")).toBe(false);
	});
});

describe("isPathShapedSlashToken", () => {
	test("bare slash and multi-segment paths are path-shaped", () => {
		expect(isPathShapedSlashToken("/")).toBe(true);
		expect(isPathShapedSlashToken("/etc/")).toBe(true);
		expect(isPathShapedSlashToken("/etc/pa")).toBe(true);
		expect(isPathShapedSlashToken("/.")).toBe(true);
		expect(isPathShapedSlashToken("/.env")).toBe(true);
	});

	test("single-segment words stay skill territory", () => {
		expect(isPathShapedSlashToken("/s")).toBe(false);
		expect(isPathShapedSlashToken("/rev")).toBe(false);
		expect(isPathShapedSlashToken("/skill:review")).toBe(false);
	});
});

describe("createProvider.getSuggestions", () => {
	test("leading command token delegates to core untouched", async () => {
		const { provider, calls } = providerWith();
		const result = await provider.getSuggestions(["/rev"], 0, 4, OPTS);
		expect(result).toEqual({ items: [{ value: "/x", label: "x" }], prefix: "/x" });
		expect(calls).toEqual([{ force: undefined }]);
	});

	test("single-segment token returns skill items", async () => {
		const { provider, calls } = providerWith();
		const result = await provider.getSuggestions(["fix this /rev"], 0, 13, OPTS);
		expect(result?.items.map((i) => i.value)).toContain("/skill:review");
		expect(calls).toEqual([]);
	});

	test("path-shaped token delegates with force", async () => {
		const { provider, calls } = providerWith();
		await provider.getSuggestions(["see /etc/"], 0, 9, OPTS);
		expect(calls).toEqual([{ force: true }]);
	});

	test("bare slash delegates with force", async () => {
		const { provider, calls } = providerWith();
		await provider.getSuggestions(["see /"], 0, 5, OPTS);
		expect(calls).toEqual([{ force: true }]);
	});

	test("skills still suggested after a leading command", async () => {
		const { provider, calls } = providerWith();
		const result = await provider.getSuggestions(["/loop fix /rev"], 0, 14, OPTS);
		expect(result?.items.map((i) => i.value)).toContain("/skill:review");
		expect(calls).toEqual([]);
	});

	test("no skill match falls back to core path completion", async () => {
		const { provider, calls } = providerWith({ items: [{ value: "/etc", label: "/etc/" }], prefix: "/etc" });
		const result = await provider.getSuggestions(["see /zzz"], 0, 8, OPTS);
		expect(result?.prefix).toBe("/etc");
		expect(calls).toEqual([{ force: true }]);
	});

	test("path-shaped FIRST token on line 0 delegates with force", async () => {
		const { provider, calls } = providerWith();
		await provider.getSuggestions(["/etc/"], 0, 5, OPTS);
		expect(calls).toEqual([{ force: true }]);
	});

	test("bare slash first token keeps the command menu", async () => {
		const { provider, calls } = providerWith();
		await provider.getSuggestions(["/"], 0, 1, OPTS);
		expect(calls).toEqual([{ force: undefined }]);
	});

	test("single-segment first token keeps command context", async () => {
		const { provider, calls } = providerWith();
		await provider.getSuggestions(["/s"], 0, 2, OPTS);
		expect(calls).toEqual([{ force: undefined }]);
	});
});

describe("createProvider.applyCompletion", () => {
	test("skill item replaces only the token mid-line", () => {
		const { provider } = providerWith();
		const item: AutocompleteItem = { value: "/skill:review", label: "review" };
		const out = provider.applyCompletion(["fix this /rev"], 0, 13, item, "/rev");
		expect(out.lines[0]).toBe("fix this /skill:review");
	});

	test("non-skill item delegates to core applyCompletion", () => {
		const { provider } = providerWith();
		const item: AutocompleteItem = { value: "/etc/passwd", label: "passwd" };
		const out = provider.applyCompletion(["see /etc/pa tail"], 0, 11, item, "/etc/pa");
		// Fake core replaces the prefix and preserves the suffix.
		expect(out.lines[0]).toBe("see /etc/passwd tail");
	});

	test("leading path-shaped item replaces the token without a second slash", () => {
		const { provider } = providerWith();
		const item: AutocompleteItem = { value: "/.env", label: ".env" };
		const out = provider.applyCompletion(["/.e"], 0, 3, item, "/.e");
		expect(out.lines[0]).toBe("/.env");
	});

	test("leading path-shaped item keeps the suffix", () => {
		const { provider } = providerWith();
		const item: AutocompleteItem = { value: "/etc/passwd", label: "passwd" };
		const out = provider.applyCompletion(["/etc/pa and more"], 0, 7, item, "/etc/pa");
		expect(out.lines[0]).toBe("/etc/passwd and more");
	});
});
