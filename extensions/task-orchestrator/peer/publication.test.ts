// publication.test.ts
//
// What this session publishes to its peers (ADR-0016): the name the user
// chose.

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
	test("a rename publishes the name the registry derived", () => {
		const { registry, renames } = registryStub("worker-2");
		const patches: Partial<Peer>[] = [];
		const publication = createPublication({ registry, publish: (p) => patches.push(p) });

		publication.rename("worker", true);
		expect(renames).toEqual(["worker:true"]);
		expect(patches).toHaveLength(1);
		expect(patches[0].name).toBe("worker-2");
	});
});
