// publication.test.ts
//
// What this session publishes to its peers (ADR-0016, ADR-0017): the intent and
// the name the user chose.

import { describe, expect, test } from "bun:test";
import { createPublication } from "./publication.ts";
import type { Peer } from "./protocol.ts";
import type { PeerRegistry } from "./registry.ts";

function registryStub(renameResult = "chosen"): { registry: PeerRegistry; renames: string[] } {
	const renames: string[] = [];
	const registry = {
		rename(name: string, explicit: boolean) {
			renames.push(`${name}:${explicit}`);
			return renameResult;
		},
	} as unknown as PeerRegistry;
	return { registry, renames };
}

describe("the peer publication", () => {
	test("the intent is published once it changed", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 });
		expect(patches).toHaveLength(1);
		expect(patches[0].intent?.label).toBe("reading the registry");
		expect(publication.fields().intent?.label).toBe("reading the registry");
	});

	test("an unchanged intent does not rewrite the registration", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 1 });
		publication.setIntent({ label: "reading the registry", paths: ["/tmp/work/a.ts"], at: 2 });
		expect(patches).toHaveLength(1);
	});

	test("a denied path never reaches the registration", () => {
		const { registry } = registryStub();
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.setIntent({ label: "reading the secret", paths: ["/tmp/work/.env"], at: 1 });
		expect(patches[0].intent?.paths ?? []).toEqual([]);
	});

	test("a rename publishes the name the registry derived", () => {
		const { registry, renames } = registryStub("worker-2");
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, cwd: "/tmp/work", publish: (p) => patches.push(p) });

		publication.rename("worker", true);
		expect(renames).toEqual(["worker:true"]);
		expect(patches[0].name).toBe("worker-2");
	});
});
