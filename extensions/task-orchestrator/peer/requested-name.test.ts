// requested-name.test.ts
//
// The name a session registers under (ADR-0016): the chosen name, and
// the derived one that carries a discriminator.

import { describe, expect, test } from "bun:test";
import { createRequestedName } from "./requested-name.ts";

describe("the requested name", () => {
	test("a chosen name is published as it is", () => {
		const requested = createRequestedName("worker", true, "01a26f08");
		expect(requested.publish("inst-1", () => true)).toBe("worker");
	});

	test("a derived name gains a discriminator when the base is taken", () => {
		const requested = createRequestedName("01a26f08", false, "01a26f08");
		expect(requested.publish("inst-1", () => true)).not.toBe("01a26f08");
		expect(requested.publish("inst-1", () => false)).toBe("01a26f08");
	});

	test("a rename to a chosen name is published as it is", () => {
		const requested = createRequestedName("01a26f08", false, "01a26f08");
		requested.rename("worker", true);
		expect(requested.publish("inst-1", () => true)).toBe("worker");
	});

	test("a rename back to a derived name is derived again", () => {
		const requested = createRequestedName("worker", true, "01a26f08");
		requested.rename("01a26f08", false);
		expect(requested.publish("inst-1", () => true)).not.toBe("01a26f08");
	});

	test("a cleared chosen name does not come back", () => {
		// The base is the session id prefix, not the chosen name.
		const requested = createRequestedName("worker", true, "01a26f08");
		requested.clear();
		expect(requested.publish("inst-1", () => false)).toBe("01a26f08");
		expect(requested.publish("inst-1", () => false)).not.toBe("worker");
	});
});
