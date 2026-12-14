// intent-store.test.ts
//
// The two rules the intent store owns: the denied-path filter, and the
// rolling window over the last turns. Both decide what a peer may learn,
// so both are pinned here (ADR-0016).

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
		expect(store.current()?.paths?.length).toBe(5);
	});
});
