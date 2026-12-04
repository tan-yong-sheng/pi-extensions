import { describe, expect, test } from "bun:test";
import { notFoundRefusal, TARGET_FORMS } from "./refusal-text.ts";

describe("notFoundRefusal", () => {
	test("names the target and the accepted forms", () => {
		const refusal = notFoundRefusal("somebody");
		expect(refusal).toContain('"somebody"');
		expect(refusal).toContain(TARGET_FORMS);
	});

	test("a hex target is not read as a git object", () => {
		// The reported failure: a target that looked like a commit sha was
		// refused, and the reader went looking for the commit instead of
		// asking who the live peers are.
		const refusal = notFoundRefusal("d08bff32");
		expect(refusal).toContain("NOT interpreted as a git object");
		expect(refusal).toContain("01a2324f");
	});

	test("a session-shaped target keeps the plain wording", () => {
		const refusal = notFoundRefusal("01a2324f");
		expect(refusal).not.toContain("git object");
		expect(refusal).toContain(TARGET_FORMS);
	});

	test("lists the live peers when the caller knows them", () => {
		const refusal = notFoundRefusal("nobody", ["01a2324f", "01a23e37"]);
		expect(refusal).toContain("Live peers: 01a2324f, 01a23e37.");
	});

	test("no live peers listed when none are known", () => {
		expect(notFoundRefusal("nobody", [])).not.toContain("Live peers");
		expect(notFoundRefusal("nobody")).not.toContain("Live peers");
	});
});
