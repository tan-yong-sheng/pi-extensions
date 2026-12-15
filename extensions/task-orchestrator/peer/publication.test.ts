// publication.test.ts
//
// What this session publishes to its peers (ADR-0016, ADR-0017): the intent and
// the name the user chose.

import { describe, expect, test } from "bun:test";
import { createPublication } from "./publication.ts";
import type { Peer } from "./protocol.ts";
import type { PeerRegistry } from "./registry.ts";

function registryStub(renameResult = "chosen"): {
	registry: PeerRegistry;
	renames: string[];
	clears: { count: number };
	patches: Partial<Peer>[];
} {
	const renames: string[] = [];
	const clears = { count: 0 };
	const patches: Partial<Peer>[] = [];
	const registry = {
		rename(name: string, explicit: boolean) {
			renames.push(`${name}:${explicit}`);
			return renameResult;
		},
		clearName() {
			clears.count += 1;
			return renameResult;
		},
	} as unknown as PeerRegistry;
	return { registry, renames, clears, patches };
}

describe("the peer publication", () => {
	test("the intent is published once it changed", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		expect(patches).toHaveLength(1);
		expect(patches[0].intent?.label).toBe("reading the registry");
		expect(publication.fields().intent?.label).toBe("reading the registry");
	});

	test("an unchanged intent does not rewrite the registration", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 2 }, 2);
		expect(patches).toHaveLength(1);
	});

	test("a denied path never reaches the registration", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the secret", paths: ["/tmp/work/.env"], at: 1 }, 1);
		expect(patches[0].intent?.paths ?? []).toEqual([]);
	});

	test("an aborted turn puts the label the peer saw before back", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		// The next turn says something else and is cut off.
		publication.setIntent({ label: "rewriting the registr", paths: ["/tmp/work/a.ts"], at: 2 }, 2);
		publication.abortIntent(2, []);
		expect(patches).toHaveLength(3);
		expect(patches[2].intent?.label).toBe("reading the registry");
	});

	test("an aborted turn that changed nothing leaves the intent standing", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		// The turn was cut off before it published anything. There is
		// nothing to put right, and the registration must not be rewritten:
		// an intent that was never in question must not be erased.
		publication.abortIntent(2, []);
		expect(patches).toHaveLength(1);
		expect(publication.fields().intent?.label).toBe("reading the registry");
	});

	test("an aborted turn before any label clears the registration", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "rewriting the registr", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		// Nothing was published before the turn, so the peer must not be
		// left with the cut-off turn's label.
		publication.abortIntent(1, []);
		expect(patches).toHaveLength(2);
		expect(patches[1].intent).toBeUndefined();
		expect(publication.fields().intent).toBeUndefined();
	});

	test("an aborted turn keeps the files its own tools touched", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		publication.setIntent({ label: "rewriting the registr", paths: ["/tmp/work/b.ts"], at: 2 }, 2);
		// The turn's own files are handed over by the caller: the store
		// cannot guess them from the published intent.
		publication.abortIntent(2, ["/tmp/work/b.ts"]);
		expect(patches[2].intent?.paths).toEqual(["/tmp/work/b.ts", "/tmp/work/a.ts"]);
	});

	test("an aborted turn that published nothing still tells the peer about the move", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
		// The cut-off turn published nothing of its own, so no label goes
		// back. But its tools touched a file, and the peer has to be told
		// about the window move, or it keeps reading the old window.
		publication.abortIntent(2, ["/tmp/work/new.ts"]);
		expect(patches[1].intent?.label).toBe("reading the registry");
		expect(patches[1].intent?.paths).toEqual(["/tmp/work/new.ts", "/tmp/work/a.ts"]);
	});

	test("a rename publishes the explicit name the registry kept", () => {
		const { registry, renames, patches } = registryStub("worker");
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.rename("worker", true);
		expect(renames).toEqual(["worker:true"]);
		expect(patches).toHaveLength(1);
		expect(patches[0].name).toBe("worker");
	});

	test("a derived rename publishes the name with its discriminator", () => {
		// A derived name is checked against the live peers, so the registry
		// may answer with a name that carries a discriminator.
		const { registry, renames, patches } = registryStub("worker-2");
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.rename("worker", false);
		expect(renames).toEqual(["worker:false"]);
		expect(patches).toHaveLength(1);
		expect(patches[0].name).toBe("worker-2");
	});

	test("a published name is cleaned of control characters", () => {
		// The name reaches a shared log and the registry, so a control
		// character in it has to go.
		const { registry, patches } = registryStub("work\ter");
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.rename("worker", true);
		expect(patches[0].name).toBe("work er");
		expect(patches[0].name).not.toBe("work\ter");
	});

	test("a cleared name is published cleaned too", () => {
		const { registry, patches } = registryStub("work\ter");
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.clear();
		expect(patches[0].name).toBe("work er");
	});

	test("a cleared name asks the registry for the fallback name", () => {
		const { registry, clears, patches } = registryStub("worker-2");
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		// The clear is not a rename: the registry owns the fallback name.
		publication.clear();
		expect(clears.count).toBe(1);
		expect(patches[0].name).toBe("worker-2");
	});
});
