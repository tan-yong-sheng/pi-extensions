import { describe, expect, it } from "bun:test";
import { createDcgBinResolver } from "../dcg-guard.ts";

// How the guard finds the dcg binary: an explicit override, the PATH, and the
// short negative cache that keeps a missing binary from costing a synchronous
// lookup on every bash call.
//
// The override is the dangerous part. The guard fails open when dcg cannot be
// run - that is deliberate, so a machine without dcg never has its tool calls
// wedged. But a MISTYPED path is a different mistake from "not installed": a
// typo must fall through to PATH, not hand the guard an unrunnable path and
// turn a hard deny into a silent allow.

describe("dcg binary lookup retry", () => {
	it("retries a cached miss after the one-minute window", () => {
		let currentTime = 1_000;
		let found: string | null = null;
		let lookups = 0;
		const lookup = createDcgBinResolver(
			() => {
				lookups += 1;
				return found;
			},
			() => currentTime,
			() => undefined,
		);

		expect(lookup()).toBe("dcg");
		expect(lookups).toBe(1);
		currentTime += 59_999;
		expect(lookup()).toBe("dcg");
		expect(lookups).toBe(1);
		found = "/tmp/dcg";
		currentTime += 1;
		expect(lookup()).toBe("/tmp/dcg");
		expect(lookups).toBe(2);
		expect(lookup()).toBe("/tmp/dcg");
		expect(lookups).toBe(2);
	});
});

describe("dcg binary override - a typo must not disable the guard", () => {
	it("uses an override that is runnable", () => {
		// The override is returned verbatim when it can be run, so the reader
		// keeps control of which dcg is used.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/opt/dcg/dcg",
			() => true,
		);
		expect(lookup()).toBe("/opt/dcg/dcg");
	});

	it("ignores an override that cannot be run and falls through to PATH", () => {
		// A typo in the env var must NOT be handed to the guard: spawn would
		// fail with ENOENT, the decision would settle as UNAVAILABLE, and the
		// guard would fail open. A mistyped path is a different mistake from
		// dcg not being installed, and it must not disable the gate.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
			() => false,
		);
		expect(lookup()).toBe("/usr/bin/dcg");
	});

	it("falls back to the plain name when the override is unrunnable and dcg is absent", () => {
		// The resolver also searches the fixed bin directories, so "dcg is not
		// installed anywhere" cannot be simulated by trimming PATH. This covers
		// the resolver's own answer for that case - the name it hands back when
		// neither the override nor any dcg is runnable.
		const lookup = createDcgBinResolver(
			() => null,
			() => 1_000,
			() => "/nonexistent/dcg-binary",
			() => false,
		);
		expect(lookup()).toBe("dcg");
	});
});
