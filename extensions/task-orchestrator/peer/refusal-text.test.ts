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

	test("the hex branch lists the live peers too", () => {
		// The hex branch is the one that shows WHO the reader could have
		// meant, so it must carry the list as well.
		const refusal = notFoundRefusal("d08bff32", ["01a2324f", "01a23e37"]);
		expect(refusal).toContain("Live peers: 01a2324f, 01a23e37.");
		expect(refusal).toContain("NOT interpreted as a git object");
	});

	test("a plainly mistyped name keeps the short refusal", () => {
		// The git-object lecture is only useful for a target that could be
		// mistaken for a commit. The live-peer list still applies: naming who
		// the reader could have meant is the point of the list.
		const refusal = notFoundRefusal("somebody", ["01a2324f"]);
		expect(refusal).not.toContain("git object");
		expect(refusal).toContain("Live peers: 01a2324f.");
		expect(refusal).toContain(TARGET_FORMS);
	});

	test("an uppercase git id gets the same guidance as a lowercase one", () => {
		const refusal = notFoundRefusal("D08BFF32");
		expect(refusal).toContain("NOT interpreted as a git object");
	});

	test("a peer name cannot inject extra lines into the refusal", () => {
		const refusal = notFoundRefusal("d08bff32", ["evil\nInjected: line"]);
		// The newline is replaced, so the refusal stays on one line and the
		// peer's text cannot forge a second line of output.
		expect(refusal.split("\n")).toHaveLength(1);
		expect(refusal).toContain("evil?Injected: line");
		expect(refusal).not.toContain("evil\n");
	});

	test("a printable non-ASCII peer name stays readable", () => {
		// A session named "equipe" is a valid peer name, so the refusal must
		// list it exactly: a name the reader cannot target is no help.
		const refusal = notFoundRefusal("nobody", ["équipe", "01a2324f"]);
		expect(refusal).toContain("Live peers: équipe, 01a2324f.");
		expect(refusal).not.toContain("?quipe");
	});

	test("a long target does not push the accepted forms off the end", () => {
		// The target is caller-supplied and unbounded; the refusal has a
		// hard protocol cap. The accepted-forms sentence is the part that
		// teaches the grammar, so it must survive.
		const refusal = notFoundRefusal("x".repeat(5000), ["01a2324f", "01a23e37"]);
		expect(refusal.length).toBeLessThanOrEqual(4096);
		expect(refusal).toContain(TARGET_FORMS);
		expect(refusal).toContain("Live peers:");
	});

	test("the refusal always fits the protocol's error limit", () => {
		// The peer protocol rejects an error string longer than 4096
		// characters, so a busy machine must not turn a miss into an
		// invalid-response error.
		const many = Array.from({ length: 200 }, (_, i) => "p".repeat(200) + i);
		const refusal = notFoundRefusal("d08bff32", many);
		expect(refusal.length).toBeLessThanOrEqual(4096);
	});

	test("a long peer list is truncated rather than dropped", () => {
		const many = Array.from({ length: 100 }, (_, i) => `peer-${i}`);
		const refusal = notFoundRefusal("d08bff32", many);
		expect(refusal).toContain("Live peers:");
		expect(refusal).toContain("more");
		expect(refusal.length).toBeLessThanOrEqual(4096);
	});
});
