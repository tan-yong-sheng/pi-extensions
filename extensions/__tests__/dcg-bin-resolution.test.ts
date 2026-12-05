import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDcgBinResolver, hasRunnableExtension, isPeImage, resolveOverride } from "../dcg-guard.ts";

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
	it("uses an override that resolves to a runnable binary", () => {
		// A runnable override is used as-is, so the reader keeps control of
		// which dcg runs.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/opt/dcg/dcg",
			() => "/opt/dcg/dcg",
		);
		expect(lookup()).toBe("/opt/dcg/dcg");
	});

	it("uses a bare command name that PATH resolves", () => {
		// `DCG_BIN=dcg-nightly` names a command, not a path. Before the override
		// was checked with `isRunnable`, which resolves a bare name against the
		// cwd, so a perfectly good PATH entry was discarded and the guard
		// silently fell back to the system dcg.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "dcg-nightly",
			() => "/usr/local/bin/dcg-nightly",
		);
		expect(lookup()).toBe("/usr/local/bin/dcg-nightly");
	});

	it("ignores an override that resolves to nothing and falls through to PATH", () => {
		// A typo in the env var must NOT be handed to the guard: spawn would
		// fail with ENOENT, the decision would settle as UNAVAILABLE, and the
		// guard would fail open. A mistyped path is a different mistake from
		// dcg not being installed, and it must not disable the gate.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
			() => null,
		);
		expect(lookup()).toBe("/usr/bin/dcg");
	});

	it("ignores a bare name that is on no PATH entry", () => {
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "dcg-typo",
			() => null,
		);
		expect(lookup()).toBe("/usr/bin/dcg");
	});

	it("falls back to the plain name when the override resolves to nothing and dcg is absent", () => {
		// The resolver also searches the fixed bin directories, so "dcg is not
		// installed anywhere" cannot be simulated by trimming PATH. This covers
		// the resolver's own answer for that case - the name it hands back when
		// neither the override nor any dcg is runnable.
		const lookup = createDcgBinResolver(
			() => null,
			() => 1_000,
			() => "/nonexistent/dcg-binary",
			() => null,
		);
		expect(lookup()).toBe("dcg");
	});
});

describe("dcg binary override - resolved the way spawn resolves it", () => {
	// The seam above injects the resolution, so it proves the CALLER's
	// contract. These tests use the real resolver, because the bug lived
	// there: `isRunnable` resolves a bare name against the cwd, so a command
	// name that was on PATH looked unrunnable and got dropped.
	it("accepts a bare command name that PATH resolves", () => {
		const dir = mkdtempSync(join(tmpdir(), "dcg-override-"));
		try {
			const bin = join(dir, "dcg-nightly");
			writeFileSync(bin, "#!/bin/sh\nexit 0\n");
			chmodSync(bin, 0o755);
			const savedPath = process.env.PATH;
			process.env.PATH = dir;
			try {
				const lookup = createDcgBinResolver(
					() => "/usr/bin/dcg",
					() => 1_000,
					() => "dcg-nightly",
				);
				expect(lookup()).toBe(bin);
			} finally {
				process.env.PATH = savedPath;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drops a bare command name that is on no PATH entry", () => {
		const savedPath = process.env.PATH;
		process.env.PATH = "";
		try {
			const lookup = createDcgBinResolver(
				() => "/usr/bin/dcg",
				() => 1_000,
				() => "dcg-not-a-real-command",
			);
			expect(lookup()).toBe("/usr/bin/dcg");
		} finally {
			process.env.PATH = savedPath;
		}
	});

	it("drops a mistyped path even when a dcg exists on PATH", () => {
		// The original defect: the mistyped path was handed to spawn, the
		// decision settled as UNAVAILABLE and the guard failed open.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
		);
		expect(lookup()).toBe("/usr/bin/dcg");
	});
});

describe("dcg binary override - the resolution property", () => {
	it("never hands back an override that cannot be run", () => {
		// The property that matters, asserted WITHOUT a dcg installed: the
		// guard must never resolve the mistyped path. An end-to-end "the
		// command was blocked" check passes on a machine without dcg even
		// with the bug back in place, because the guard then fails open - so
		// the bug hides in the branch that never ran.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
		);
		expect(lookup()).not.toBe("/nonexistent/typo-dcg");
	});

	it("retries a mistyped override after the one-minute window", () => {
		// The override lookup is memoised, so a mistyped path must not be
		// cached forever: fixing the path or installing the binary mid
		// session has to be picked up, exactly like a missing dcg.
		let currentTime = 1_000;
		let resolvable = false;
		let attempts = 0;
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => currentTime,
			() => "/nonexistent/typo-dcg",
			() => {
				attempts += 1;
				return resolvable ? "/opt/dcg/dcg" : null;
			},
		);

		expect(lookup()).toBe("/usr/bin/dcg");
		expect(attempts).toBe(1);
		currentTime += 59_999;
		expect(lookup()).toBe("/usr/bin/dcg");
		expect(attempts).toBe(1);
		resolvable = true;
		currentTime += 1;
		expect(lookup()).toBe("/opt/dcg/dcg");
		expect(attempts).toBe(2);
	});
});

describe("dcg binary override - the Windows rule", () => {
	// On Windows `isRunnable` proves only that a file exists (Node's `X_OK`
	// is a no-op there), so an existing but non-runnable file would pass the
	// check and then fail to launch - which is the deny-to-allow path the
	// guard's comments claim to close. CI runs on Linux, so the platform is
	// injected to make the Windows rule testable here.
	it("rejects an existing file Windows would not run", () => {
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const data = join(dir, "dcg.txt");
			writeFileSync(data, "not a program\n");
			chmodSync(data, 0o755);
			expect(resolveOverride(data, "win32")).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts a file whose extension Windows runs", () => {
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const exe = join(dir, "dcg.exe");
			writeFileSync(exe, "MZ stub\n");
			chmodSync(exe, 0o755);
			expect(resolveOverride(exe, "win32")).toBe(exe);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts a PE binary whatever its extension is", () => {
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const binary = join(dir, "dcg.bin");
			writeFileSync(binary, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
			chmodSync(binary, 0o755);
			expect(resolveOverride(binary, "win32")).toBe(binary);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps the same file on a POSIX host", () => {
		// The Windows rule must not leak into POSIX: there the executable
		// bit is the guarantee and the name is irrelevant.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const data = join(dir, "dcg.txt");
			writeFileSync(data, "not a program\n");
			chmodSync(data, 0o755);
			expect(resolveOverride(data, "linux")).toBe(data);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a bare name whose PATH entry Windows would not run", () => {
		// The bare name resolves through PATH, so the Windows rule has to
		// apply to the file it found, not only to an explicit path.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const data = join(dir, "dcg-nightly.txt");
			writeFileSync(data, "not a program\n");
			chmodSync(data, 0o755);
			const savedPath = process.env.PATH;
			process.env.PATH = dir;
			try {
				expect(resolveOverride("dcg-nightly.txt", "win32")).toBeNull();
			} finally {
				process.env.PATH = savedPath;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Windows runnable-extension helpers", () => {
	it("accepts the extensions PATHEXT lists", () => {
		expect(hasRunnableExtension(".exe", ".COM;.EXE;.BAT;.CMD")).toBe(true);
		expect(hasRunnableExtension(".CMD", ".COM;.EXE;.BAT;.CMD")).toBe(true);
		expect(hasRunnableExtension(".bat", ".COM;.EXE;.BAT;.CMD")).toBe(true);
	});

	it("rejects an extension PATHEXT does not list", () => {
		expect(hasRunnableExtension(".txt", ".COM;.EXE;.BAT;.CMD")).toBe(false);
		expect(hasRunnableExtension("", ".COM;.EXE;.BAT;.CMD")).toBe(false);
	});

	it("reads the PE header", () => {
		expect(isPeImage(Buffer.from([0x4d, 0x5a]))).toBe(true);
		expect(isPeImage(Buffer.from([0x23, 0x21]))).toBe(false);
		expect(isPeImage(Buffer.alloc(0))).toBe(false);
	});
});
