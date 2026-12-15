// intent-store.test.ts
//
// The two rules the intent store owns: the denied-path filter, and the
// rolling window over the last turns. Both decide what a peer may learn,
// so both are pinned here (ADR-0017).

import { describe, expect, test } from "bun:test";
import { createIntentStore } from "./intent-store.ts";

describe("intent store", () => {
	test("publishes the label and the paths", () => {
		const store = createIntentStore();
		const published = store.publish({ label: "rewriting the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		expect(published?.label).toBe("rewriting the registry");
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
		expect(store.current()?.label).toBe("rewriting the registry");
	});

	test("drops a denied path before it reaches the caller", () => {
		const store = createIntentStore();
		const published = store.publish(
			{ label: "work", paths: ["/tmp/a.ts", "/home/u/.ssh/id_rsa", "/tmp/app/.env"], at: 1 },
			"/tmp/work",
		);
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
	});

	test("resolves a relative path against the cwd", () => {
		const store = createIntentStore();
		const published = store.publish({ label: "work", paths: ["src/a.ts"], at: 1 }, "/tmp/work");
		expect(published?.paths).toEqual(["/tmp/work/src/a.ts"]);
	});

	test("an unchanged intent publishes nothing, so the file is not rewritten", () => {
		const store = createIntentStore();
		expect(store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work")).toBeDefined();
		// The same words about the same files, at another time: not a change.
		expect(store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work")).toBeUndefined();
	});

	test("a changed label publishes", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		expect(store.publish({ label: "other", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work")).toBeDefined();
	});

	test("an empty intent publishes nothing and leaves the last one standing", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		expect(store.publish(undefined, "/tmp/work")).toBeUndefined();
		expect(store.current()?.label).toBe("work");
	});

	test("the paths are a rolling window over the last turns", () => {
		const store = createIntentStore();
		store.publish({ label: "one", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		// A later turn that touches no file keeps the earlier file listed.
		const second = store.publish({ label: "two", paths: [], at: 2 }, "/tmp/work");
		expect(second?.paths).toEqual(["/tmp/a.ts"]);
		// A later turn that touches a new file lists both.
		const third = store.publish({ label: "three", paths: ["/tmp/b.ts"], at: 3 }, "/tmp/work");
		expect(third?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("the rolling window is bounded", () => {
		const store = createIntentStore();
		for (let index = 0; index < 12; index += 1) {
			store.publish({ label: `turn ${index}`, paths: [`/tmp/f${index}.ts`], at: index }, "/tmp/work");
		}
		// The newest five, in recency order: an implementation that dropped
		// the newest or kept the oldest must not pass this.
		expect(store.current()?.paths).toEqual(["/tmp/f11.ts", "/tmp/f10.ts", "/tmp/f9.ts", "/tmp/f8.ts", "/tmp/f7.ts"]);
	});

	test("a turn that says nothing still adds the files it touched", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		// The label cleans away, so this turn has no words of its own - but
		// the files it touched are still this session's work.
		const published = store.publish({ label: "\n", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work");
		expect(published?.label).toBe("work");
		expect(published?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("a turn with no words before any label publishes nothing", () => {
		const store = createIntentStore();
		expect(store.publish({ label: "", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work")).toBeUndefined();
		// The path is kept for the turn that does say something.
		const published = store.publish({ label: "work", paths: [], at: 2 }, "/tmp/work");
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
	});

	test("an aborted turn puts the label the peer saw before back", () => {
		const store = createIntentStore();
		// The turn begins with the peer's current intent in view.
		store.beginTurn();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		// The next turn begins, and is cut off after it said something
		// else. Its label went out with the live publication, so the peer
		// must be put right.
		store.beginTurn();
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work");
		const restored = store.abortTurn();
		expect(restored?.label).toBe("Reading the registry");
		expect(store.current()?.label).toBe("Reading the registry");
	});

	test("an aborted turn keeps the files its tools really touched", () => {
		const store = createIntentStore();
		store.beginTurn();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work");
		store.beginTurn();
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work");
		const restored = store.abortTurn();
		// The tool ran, so the file it touched is this session's work and
		// stays in the window.
		expect(restored?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("an aborted turn before any label leaves the peer with nothing", () => {
		const store = createIntentStore();
		store.beginTurn();
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 1 }, "/tmp/work");
		// Nothing was published before the turn, so there is nothing to
		// put back: the peer must not be left with the cut-off label.
		expect(store.abortTurn()).toBeUndefined();
		expect(store.current()).toBeUndefined();
	});
});
