import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createDcgBinResolver, resolveOverride } from "../dcg-guard.ts";
import { hasRunnableExtension, isPeImage, resolveOnPath } from "../lib/resolve-bin.ts";

/**
 * A minimal PE image: the `MZ` DOS header, the `e_lfanew` offset, and the
 * signature it points at.
 */
function peImage(): Buffer {
	const header = Buffer.alloc(0x84);
	header[0] = 0x4d;
	header[1] = 0x5a;
	header.writeUInt32LE(0x80, 0x3c);
	header[0x80] = 0x50;
	header[0x81] = 0x45;
	header[0x82] = 0x00;
	header[0x83] = 0x00;
	return header;
}

/**
 * A DOS header with no signature behind it.
 *
 * Every DOS executable starts with `MZ`, so the header alone does not make a
 * file runnable. The buffer is long enough for the offset to be in range, so
 * the signature comparison rejects it, not a short read.
 */
function mzOnlyImage(): Buffer {
	const header = Buffer.alloc(0x84);
	header[0] = 0x4d;
	header[1] = 0x5a;
	header.writeUInt32LE(0x80, 0x3c);
	return header;
}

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
		//
		// The seam injects the resolution, so this proves the CALLER's
		// contract. The resolver itself is exercised below, against the real
		// lookup, because that is where the defect was.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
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
		//
		// This is asserted WITHOUT a dcg installed, which is what makes it
		// useful on CI: an end-to-end "the command was blocked" check passes
		// on a machine without dcg even with the bug back in place, because
		// the guard then fails open - so the bug hides in the branch that
		// never runs. The guard must never resolve the mistyped path.
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => 1_000,
			() => "/nonexistent/typo-dcg",
		);
		expect(lookup()).toBe("/usr/bin/dcg");
		expect(lookup()).not.toBe("/nonexistent/typo-dcg");
	});
});

describe("dcg binary override - the resolution property", () => {
	it("never caches a hit, and holds a miss for the retry window", () => {
		// A positive override must not outlive its binary: if the file is
		// moved or uninstalled mid session, handing the stale path to
		// `spawn` fails ENOENT, the decision settles as UNAVAILABLE, and the
		// guard fails open - the deny-to-allow this PR exists to close. A
		// miss is cached for the same brief window a missing dcg gets, since
		// resolving a bare name ends in a `which` spawn.
		let resolvable = true;
		let currentTime = 1_000;
		const lookup = createDcgBinResolver(
			() => "/usr/bin/dcg",
			() => currentTime,
			() => "/opt/dcg/dcg",
			() => (resolvable ? "/opt/dcg/dcg" : null),
		);

		// Never cached: the moment the file stops resolving, the override is
		// dropped and the ordinary lookup takes over.
		expect(lookup()).toBe("/opt/dcg/dcg");
		resolvable = false;
		expect(lookup()).toBe("/usr/bin/dcg");

		// The miss is held briefly so a broken override does not cost a
		// spawn on every bash call...
		resolvable = true;
		expect(lookup()).toBe("/usr/bin/dcg");
		// ...but the window ends, and a fixed override is picked up.
		currentTime += 60_000;
		expect(lookup()).toBe("/opt/dcg/dcg");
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

	it("completes an extensionless path the way CreateProcess does", () => {
		// `DCG_BIN=C:\\Tools\\dcg` runs `C:\\Tools\\dcg.exe`: CreateProcess
		// appends `.exe` when the file name carries no extension. Rejecting
		// the path as written would ignore a working override.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const exe = join(dir, "dcg.exe");
			writeFileSync(exe, peImage());
			chmodSync(exe, 0o755);
			expect(resolveOverride(join(dir, "dcg"), "win32")).toBe(exe);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a batch file the guard cannot spawn", () => {
		// The guard spawns without a shell, and Windows cannot launch a
		// batch file that way - it needs cmd.exe. Selecting one would fail
		// to spawn and the guard would fail open.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			for (const name of ["dcg.bat", "dcg.cmd"]) {
				const script = join(dir, name);
				writeFileSync(script, "@echo off\n");
				chmodSync(script, 0o755);
				expect(resolveOverride(script, "win32")).toBeNull();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("accepts a PE binary whatever its extension is", () => {
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const binary = join(dir, "dcg.bin");
			writeFileSync(binary, peImage());
			chmodSync(binary, 0o755);
			expect(resolveOverride(binary, "win32")).toBe(binary);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads the signature past a large DOS stub", () => {
		// A big DOS stub pushes `e_lfanew` past any fixed-size prefix, and a
		// fixed read would reject a valid binary.
		const stub = Buffer.alloc(0x504);
		stub[0] = 0x4d;
		stub[1] = 0x5a;
		stub.writeUInt32LE(0x500, 0x3c);
		stub.write("PE\0\0", 0x500, "latin1");
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const binary = join(dir, "dcg.bin");
			writeFileSync(binary, stub);
			chmodSync(binary, 0o755);
			expect(resolveOverride(binary, "win32")).toBe(binary);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects an MZ-only file that carries no PE signature", () => {
		// The DOS header starts with MZ, but every DOS executable carries
		// that too. The PE signature is what makes the file a Windows
		// executable, so an MZ-only file must not be selected.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const fake = join(dir, "dcg.bin");
			writeFileSync(fake, mzOnlyImage());
			chmodSync(fake, 0o755);
			expect(resolveOverride(fake, "win32")).toBeNull();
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

	it("keeps searching PATH past a candidate the consumer rejects", () => {
		// `where.exe` lists every match in PATH order. A caller whose spawn
		// rules reject the first match (on Windows a `.cmd`, which needs
		// `cmd.exe`) must be able to keep searching: taking that hit, rejecting
		// it, and giving up would report "not found" and fail open while a
		// runnable copy sits right behind it.
		//
		// The two entries share one literal name so the lookup finds both on
		// any host; Windows adds its extension variants on top of this.
		const first = mkdtempSync(join(tmpdir(), "dcg-win-a-"));
		const second = mkdtempSync(join(tmpdir(), "dcg-win-b-"));
		try {
			const rejected = join(first, "dcg-nightly");
			const accepted = join(second, "dcg-nightly");
			writeFileSync(rejected, "not runnable\n");
			chmodSync(rejected, 0o755);
			writeFileSync(accepted, "runnable\n");
			chmodSync(accepted, 0o755);
			const savedPath = process.env.PATH;
			process.env.PATH = [first, second, savedPath ?? ""].join(delimiter);
			try {
				// Without the filter the first PATH entry wins.
				expect(resolveOnPath({ names: "dcg-nightly" })).toBe(rejected);
				// With it, the search continues past the rejected entry.
				expect(
					resolveOnPath({
						names: "dcg-nightly",
						accept: (path) => path !== rejected,
					}),
				).toBe(accepted);
			} finally {
				process.env.PATH = savedPath;
			}
		} finally {
			rmSync(first, { recursive: true, force: true });
			rmSync(second, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"keeps searching the which/where.exe result list past a rejected candidate",
		() => {
			// The PATH-directory loop above never reaches `pathLookup`: it finds
			// the file by joining each PATH entry with the name. `pathLookup` is
			// only consulted when that loop misses, which is the normal case on
			// Windows, where `where.exe` expands a bare name to its extension
			// variants. Its own `accept` check therefore needs its own test.
			//
			// The targets live outside every PATH directory, so the only way to
			// find them is the resolver's output. A `which` stub reports both,
			// the way `where.exe` reports every match.
			const stub = mkdtempSync(join(tmpdir(), "dcg-which-"));
			const targets = mkdtempSync(join(tmpdir(), "dcg-targets-"));
			try {
				const rejected = join(targets, "dcg-lookup-probe");
				const accepted = join(targets, "dcg-lookup-probe-2");
				writeFileSync(rejected, "x\n");
				chmodSync(rejected, 0o755);
				writeFileSync(accepted, "x\n");
				chmodSync(accepted, 0o755);
				writeFileSync(
					join(stub, "which"),
					`#!/bin/sh\nprintf '%s\\n%s\\n' '${rejected}' '${accepted}'\n`,
				);
				chmodSync(join(stub, "which"), 0o755);
				const savedPath = process.env.PATH;
				process.env.PATH = [stub, savedPath ?? ""].join(delimiter);
				try {
					expect(resolveOnPath({ names: "dcg-lookup-probe" })).toBe(rejected);
					expect(
						resolveOnPath({
							names: "dcg-lookup-probe",
							accept: (path) => path !== rejected,
						}),
					).toBe(accepted);
				} finally {
					process.env.PATH = savedPath;
				}
			} finally {
				rmSync(stub, { recursive: true, force: true });
				rmSync(targets, { recursive: true, force: true });
			}
		},
	);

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

	// The fixture name is a Windows path fragment no Windows host can create as
	// one file, and the `linux` half needs POSIX PATH semantics. The win32 rule
	// is what this test injects, so POSIX CI covers it fully.
	it.skipIf(process.platform === "win32")("reads a drive-relative path as a path on Windows", () => {
		// `C:dcg.exe` has no separator but is a drive-relative path on
		// Windows. Treating it as a command name would look it up on PATH
		// and find something else entirely.
		//
		// The proof is a file that EXISTS on PATH under the drive-relative
		// name. If the override were treated as a command name, PATH would
		// return it; treated as a path, it does not exist and is rejected.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const exe = join(dir, "C:dcg.exe");
			writeFileSync(exe, "MZ stub\n");
			chmodSync(exe, 0o755);
			const savedPath = process.env.PATH;
			process.env.PATH = dir;
			try {
				// Windows: a drive-relative path, so it is a path - and
				// `C:dcg.exe` relative to the cwd does not exist.
				expect(resolveOverride("C:dcg.exe", "win32")).toBeNull();
				// POSIX: the same string is an ordinary command name, so
				// PATH finds the file.
				expect(resolveOverride("C:dcg.exe", "linux")).toBe(exe);
			} finally {
				process.env.PATH = savedPath;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// A backslash is a separator on a Windows host, so the fixture cannot exist
	// there. The POSIX rule is what this test injects.
	it.skipIf(process.platform === "win32")("keeps a backslash in a command name on POSIX", () => {
		// On POSIX a backslash is an ordinary character, so a command name
		// may contain one. Treating it as a path separator would reject a
		// name that PATH can actually resolve.
		const dir = mkdtempSync(join(tmpdir(), "dcg-win-"));
		try {
			const bin = join(dir, "dcg\\nightly");
			writeFileSync(bin, "#!/bin/sh\nexit 0\n");
			chmodSync(bin, 0o755);
			const savedPath = process.env.PATH;
			process.env.PATH = dir;
			try {
				expect(resolveOverride("dcg\\nightly", "linux")).toBe(bin);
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
		expect(hasRunnableExtension(".COM", ".COM;.EXE;.BAT;.CMD")).toBe(true);
	});

	it("rejects an extension PATHEXT does not list", () => {
		expect(hasRunnableExtension(".txt", ".COM;.EXE;.BAT;.CMD")).toBe(false);
		expect(hasRunnableExtension("", ".COM;.EXE;.BAT;.CMD")).toBe(false);
	});

	it("rejects batch files the guard cannot spawn", () => {
		expect(hasRunnableExtension(".bat", ".COM;.EXE;.BAT;.CMD")).toBe(false);
		expect(hasRunnableExtension(".cmd", ".COM;.EXE;.BAT;.CMD")).toBe(false);
	});

	it("reads the PE signature", () => {
		const dos = peImage().subarray(0, 0x40);
		const signature = Buffer.from("PE\0\0", "latin1");
		expect(isPeImage(dos, signature)).toBe(true);
		// MZ alone is not a PE image.
		expect(isPeImage(mzOnlyImage().subarray(0, 0x40), Buffer.alloc(4))).toBe(false);
		expect(isPeImage(dos, Buffer.from([0x50, 0x45]))).toBe(false);
		expect(isPeImage(dos, Buffer.alloc(4))).toBe(false);
		expect(isPeImage(Buffer.from([0x23, 0x21]), signature)).toBe(false);
		expect(isPeImage(Buffer.alloc(0), signature)).toBe(false);
	});
});
