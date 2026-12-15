// intent-store.test.ts
//
// The two rules the intent store owns: the denied-path filter, and the
// rolling window over the last turns. Both decide what a peer may learn,
// so both are pinned here (ADR-0017).
//
// The store also owns what a turn that was cut off undoes. That is
// pinned here too: the outcome says what the registration must carry
// now, and the three outcomes must not be confused with one another.

import { describe, expect, test } from "bun:test";
import { createIntentStore } from "./intent-store.ts";

describe("intent store", () => {
	test("publishes the label and the paths", () => {
		const store = createIntentStore();
		const published = store.publish({ label: "rewriting the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		expect(published?.label).toBe("rewriting the registry");
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
		expect(store.current()?.label).toBe("rewriting the registry");
	});

	test("drops a denied path before it reaches the caller", () => {
		const store = createIntentStore();
		const published = store.publish(
			{ label: "work", paths: ["/tmp/a.ts", "/home/u/.ssh/id_rsa", "/tmp/app/.env"], at: 1 },
			"/tmp/work",
			1,
		);
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
	});

	test("resolves a relative path against the cwd", () => {
		const store = createIntentStore();
		const published = store.publish({ label: "work", paths: ["src/a.ts"], at: 1 }, "/tmp/work", 1);
		expect(published?.paths).toEqual(["/tmp/work/src/a.ts"]);
	});

	test("an unchanged intent publishes nothing, so the file is not rewritten", () => {
		const store = createIntentStore();
		expect(store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1)).toBeDefined();
		// The same words about the same files, at another time: not a change.
		expect(store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work", 2)).toBeUndefined();
	});

	test("a changed label publishes", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		expect(store.publish({ label: "other", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work", 2)).toBeDefined();
	});

	test("an empty intent publishes nothing and leaves the last one standing", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		expect(store.publish(undefined, "/tmp/work", 2)).toBeUndefined();
		expect(store.current()?.label).toBe("work");
	});

	test("the paths are a rolling window over the last turns", () => {
		const store = createIntentStore();
		store.publish({ label: "one", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// A later turn that touches no file keeps the earlier file listed.
		const second = store.publish({ label: "two", paths: [], at: 2 }, "/tmp/work", 2);
		expect(second?.paths).toEqual(["/tmp/a.ts"]);
		// A later turn that touches a new file lists both.
		const third = store.publish({ label: "three", paths: ["/tmp/b.ts"], at: 3 }, "/tmp/work", 3);
		expect(third?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("the rolling window is bounded", () => {
		const store = createIntentStore();
		for (let index = 0; index < 12; index += 1) {
			store.publish({ label: `turn ${index}`, paths: [`/tmp/f${index}.ts`], at: index }, "/tmp/work", index + 1);
		}
		// The newest five, in recency order: an implementation that dropped
		// the newest or kept the oldest must not pass this.
		expect(store.current()?.paths).toEqual(["/tmp/f11.ts", "/tmp/f10.ts", "/tmp/f9.ts", "/tmp/f8.ts", "/tmp/f7.ts"]);
	});

	test("a turn that says nothing still adds the files it touched", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// The label cleans away, so this turn has no words of its own - but
		// the files it touched are still this session's work.
		const published = store.publish({ label: "\n", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work", 2);
		expect(published?.label).toBe("work");
		expect(published?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("a turn with no words before any label publishes nothing", () => {
		const store = createIntentStore();
		expect(store.publish({ label: "", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1)).toBeUndefined();
		// The path is kept for the turn that does say something.
		const published = store.publish({ label: "work", paths: [], at: 2 }, "/tmp/work", 2);
		expect(published?.paths).toEqual(["/tmp/a.ts"]);
	});
});

describe("the intent store and a turn that was cut off", () => {
	test("an aborted turn puts the label the peer saw before back", () => {
		const store = createIntentStore();
		// The peer shows this intent before the turn that is cut off.
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// The next turn says something else, and its label goes out with
		// the live publication, so the peer must be put right.
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/a.ts"], at: 2 }, "/tmp/work", 2);
		const outcome = store.abortTurn(2, [], "/tmp/work");
		expect(outcome).toEqual({
			action: "restore",
			intent: { label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 },
		});
		expect(store.current()?.label).toBe("Reading the registry");
	});

	test("an aborted turn keeps the files its tools really touched", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work", 2);
		// The tool ran, so the file it touched is this session's work and
		// stays in the window. The files are handed over by the caller:
		// the store cannot guess them from the published intent, because a
		// turn that said nothing published no paths.
		const outcome = store.abortTurn(2, ["/tmp/b.ts"], "/tmp/work");
		expect(outcome.action).toBe("restore");
		expect(store.current()?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("an aborted turn with no label of its own keeps the files it touched", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// The turn said nothing, so it published no paths of its own, and
		// the peer still shows the label from before. Its own file is
		// handed over by the caller.
		store.publish({ label: "", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work", 2);
		const outcome = store.abortTurn(2, ["/tmp/b.ts"], "/tmp/work");
		// Nothing named the cut-off turn, so there is nothing to put
		// right: the registration stands.
		expect(outcome).toEqual({ action: "keep" });
		// The file the turn's tool touched is still this session's work.
		expect(store.current()?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("an aborted turn before any label leaves the peer with nothing", () => {
		const store = createIntentStore();
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 1 }, "/tmp/work", 1);
		// Nothing was published before the turn, so there is nothing to
		// put back: the peer must not be left with the cut-off label.
		expect(store.abortTurn(1, ["/tmp/b.ts"], "/tmp/work")).toEqual({ action: "clear" });
		expect(store.current()).toBeUndefined();
	});

	test("an aborted turn that changed nothing leaves the intent standing", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// The turn began and published nothing the store knows of, so
		// there is nothing to undo. The registration stands: writing it
		// again would erase an intent that was never in question.
		expect(store.abortTurn(2, [], "/tmp/work")).toEqual({ action: "keep" });
		expect(store.current()?.label).toBe("Reading the registry");
	});

	test("an aborted turn whose turn never published keeps an earlier turn's intent", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// A turn that published nothing of its own is aborted. The intent
		// the peer shows is the earlier turn's, and it is not in question.
		expect(store.abortTurn(2, [], "/tmp/work")).toEqual({ action: "keep" });
		expect(store.current()?.label).toBe("Reading the registry");
	});

	test("an aborted turn is undone against the state before its own first publication", () => {
		const store = createIntentStore();
		// The peer shows this intent.
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		// The turn that is cut off begins while the service is down: it
		// has no snapshot of its own yet, so the state before it is the
		// one the peer sees.
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work", 2);
		const outcome = store.abortTurn(2, ["/tmp/b.ts"], "/tmp/work");
		expect(outcome).toEqual({
			action: "restore",
			intent: { label: "Reading the registry", paths: ["/tmp/b.ts", "/tmp/a.ts"], at: 1 },
		});
	});

	test("the aborted turn's own files are not published twice", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		store.publish({ label: "Rewriting the registr", paths: ["/tmp/b.ts"], at: 2 }, "/tmp/work", 2);
		// The file was named twice: once by the publication, once by the
		// caller. It is one file, so it takes one slot.
		store.abortTurn(2, ["/tmp/b.ts"], "/tmp/work");
		expect(store.current()?.paths).toEqual(["/tmp/b.ts", "/tmp/a.ts"]);
	});

	test("a denied path in the aborted turn's files never reaches the window", () => {
		const store = createIntentStore();
		store.publish({ label: "Reading the registry", paths: ["/tmp/a.ts"], at: 1 }, "/tmp/work", 1);
		store.publish({ label: "Rewriting the registr", paths: [], at: 2 }, "/tmp/work", 2);
		store.abortTurn(2, ["/home/u/.ssh/id_rsa"], "/tmp/work");
		expect(store.current()?.paths).toEqual(["/tmp/a.ts"]);
	});

	test("an aborted turn keeps its newest files, not its oldest", () => {
		const store = createIntentStore();
		store.publish({ label: "one", paths: ["/tmp/old.ts"], at: 1 }, "/tmp/work", 1);
		store.publish({ label: "two", paths: ["/tmp/old.ts"], at: 2 }, "/tmp/work", 2);
		// The turn touched six files: more than the window holds. The
		// files it is working on now must survive, not the ones it
		// touched first.
		const outcome = store.abortTurn(
			2,
			["/tmp/n0.ts", "/tmp/n1.ts", "/tmp/n2.ts", "/tmp/n3.ts", "/tmp/n4.ts", "/tmp/n5.ts"],
			"/tmp/work",
		);
		expect(outcome.action).toBe("restore");
		const paths = outcome.action === "restore" ? outcome.intent.paths : undefined;
		// The exact window, in order: the newest file first, and only as
		// many as the window holds. A set-membership assertion would pass
		// on a window in the wrong order, or on one that kept a file the
		// window had no room for.
		expect(paths).toEqual([
			"/tmp/n5.ts",
			"/tmp/n4.ts",
			"/tmp/n3.ts",
			"/tmp/n2.ts",
			"/tmp/n1.ts",
		]);
	});

	test("an aborted turn that published nothing still moves the window", () => {
		const store = createIntentStore();
		store.publish({ label: "work", paths: ["/tmp/old.ts"], at: 1 }, "/tmp/work", 1);
		// The turn published nothing, so there is nothing to undo, but
		// its own files joined the window and the peer has to be told.
		const outcome = store.abortTurn(2, ["/tmp/new.ts"], "/tmp/work");
		expect(outcome.action).toBe("move");
		expect(outcome.action === "move" ? outcome.intent.paths : undefined).toEqual([
			"/tmp/new.ts",
			"/tmp/old.ts",
		]);
	});
});
