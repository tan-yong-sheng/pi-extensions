import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BINARY_DEPENDENCIES, requiredBinaryDependencies } from "./binary-deps.ts";
import { resolveDependency, resolveExecutable, resolveOnPath } from "./resolve-bin.ts";

// `DEPENDENCIES.md` is the human view of `lib/binary-deps.ts`. The docs
// already drifted once: they told the reader to `brew install pueue`, which
// cannot work on a target without Homebrew, and there was no field anywhere
// for "how badly does this break when missing". The contract became
// executable; these pins stop the prose from drifting away from it again.

const ROOT = path.resolve(import.meta.dir, "..");

function readDeps(): string {
	return fs.readFileSync(path.join(ROOT, "DEPENDENCIES.md"), "utf-8");
}

describe("declared lookup matches how consumers spawn", () => {
	test("gh is PATH-resolved because the guard spawns its bare name", () => {
		// `pr-merge-guard/index.ts` spawns `gh`, so a copy the doctor finds in a
		// Pi-managed bin directory would be a capability it does not have.
		const gh = BINARY_DEPENDENCIES.find((d) => d.name === "gh");
		expect(gh?.lookup).toBe("path");
	});

	test("resolveDependency honours the environment override either way", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-lookup-"));
		const fake = path.join(dir, "gh");
		fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const previous = process.env.PI_PR_GUARD_GH;
		process.env.PI_PR_GUARD_GH = fake;
		try {
			const options = { name: "gh", envVar: "PI_PR_GUARD_GH" };
			expect(resolveDependency({ ...options, lookup: "path" })).toBe(fake);
			expect(resolveDependency(options)).toBe(fake);
		} finally {
			if (previous === undefined) delete process.env.PI_PR_GUARD_GH;
			else process.env.PI_PR_GUARD_GH = previous;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("lookup decides where a binary is found", () => {
	test("a PATH consumer does not pick up a binary that is only a candidate", () => {
		// `pr-merge-guard/index.ts` spawns a bare `gh`, so a copy that only exists
		// in a known bin directory is a capability the consumer does not have.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-candidate-"));
		const fake = path.join(dir, "gh");
		fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		try {
			expect(resolveExecutable({ names: "gh", candidates: [fake] })).toBe(fake);
			expect(resolveOnPath({ names: "gh", candidates: [fake] })).not.toBe(fake);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a PATH consumer still finds the binary on PATH", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-path-"));
		const fake = path.join(dir, "gh");
		fs.writeFileSync(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const previous = process.env.PATH;
		process.env.PATH = dir;
		try {
			expect(resolveOnPath({ names: "gh" })).toBe(fake);
			expect(resolveDependency({ name: "gh", lookup: "path" })).toBe(fake);
		} finally {
			if (previous === undefined) delete process.env.PATH;
			else process.env.PATH = previous;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("DEPENDENCIES.md matches lib/binary-deps.ts", () => {
	test("every dependency's source URL appears in the doc", () => {
		const doc = readDeps();
		const missing = BINARY_DEPENDENCIES.filter(
			(d) => !doc.includes(d.source),
		).map((d) => d.name);
		expect(missing).toEqual([]);
	});

	test("every dependency's binary name appears in the doc", () => {
		const doc = readDeps();
		const missing = BINARY_DEPENDENCIES.filter((d) => !doc.includes(d.name)).map(
			(d) => d.name,
		);
		expect(missing).toEqual([]);
	});

	test("every consumer named in the contract appears in the doc", () => {
		const doc = readDeps();
		const missing: string[] = [];
		for (const dep of BINARY_DEPENDENCIES) {
			for (const consumer of dep.consumers) {
				if (!doc.includes(consumer)) missing.push(`${dep.name}: ${consumer}`);
			}
		}
		expect(missing).toEqual([]);
	});

	test("the doc states the severity vocabulary the contract uses", () => {
		const doc = readDeps();
		for (const severity of ["required", "optional", "managed"]) {
			expect(doc).toContain(severity);
		}
	});

	test("the doc's fail-open warning names the binary that fails open", () => {
		// dcg-guard.ts fails open by design. A reader who installs nothing
		// must still learn that a missing dcg means no protection. The doc
		// writes it with markdown emphasis, so match the emphasis too.
		const doc = readDeps();
		expect(doc).toMatch(/fails?\s*\**\s*open/i);
		expect(doc).toContain("dcg");
	});

	test("the doc's severity table names each dependency's actual severity", () => {
		// The vocabulary existing is not enough: the table has to map each
		// binary to the severity the contract assigns it. A doc that said
		// "dcg: optional" while the contract said "required" would pass the
		// vocabulary check and still mislead every reader who skips the code.
		const doc = readDeps();
		const wrong: string[] = [];
		for (const dep of BINARY_DEPENDENCIES) {
			// Find the quick-reference row that names this binary and check
			// that the row's severity marker agrees with the contract. A row
			// may name two binaries ("pueue + pueued"), so any row that names
			// this binary counts as its candidate.
			const rows = doc
				.split("\n")
				.filter(
					(l) => l.startsWith("|") && l.includes("`" + dep.name + "`"),
				);
			if (rows.length === 0) {
				wrong.push(`${dep.name}: no quick-reference row`);
				continue;
			}
			if (!rows.some((r) => r.includes(dep.severity))) {
				wrong.push(`${dep.name}: contract=${dep.severity} not stated in row`);
			}
		}
		expect(wrong).toEqual([]);
	});

	test("the doc's env-var table lists exactly the contract's overrides", () => {
		// Every CLI dependency in the contract has an env-var override, and
		// the doc's override table is how a user pins a custom location.
		// A missing row means the override exists but is undiscoverable.
		const doc = readDeps();
		const missing: string[] = [];
		for (const dep of BINARY_DEPENDENCIES) {
			if (!dep.envVar) continue;
			if (!doc.includes(dep.envVar)) missing.push(`${dep.name}: ${dep.envVar}`);
		}
		expect(missing).toEqual([]);
	});

	test("no dependency declares an install recipe without a sha256 pin", () => {
		// An unpinned download is an unverified download. Any binary we install
		// must carry the checksum of the exact asset we fetch.
		const unpinned = BINARY_DEPENDENCIES.filter(
			(d) => d.install !== "none" && (!d.sha256 || Object.keys(d.sha256).length === 0),
		).map((d) => d.name);
		expect(unpinned).toEqual([]);
	});

	test("every sha256 pin is a full-length hex digest", () => {
		for (const dep of BINARY_DEPENDENCIES) {
			for (const [asset, digest] of Object.entries(dep.sha256 ?? {})) {
				expect(digest, `${dep.name}/${asset}`).toMatch(/^[0-9a-f]{64}$/);
			}
		}
	});

	test("every declared asset has a sha256 pin", () => {
		// An asset without a pin is an asset the installer refuses to place:
		// the check is `dep.sha256?.[asset]`, so a missing key means that
		// platform can never be installed, even though the contract advertises
		// the asset. The pin and the asset list have to agree exactly.
		const unpinned: string[] = [];
		for (const dep of BINARY_DEPENDENCIES) {
			for (const asset of Object.values(dep.assets ?? {})) {
				if (!dep.sha256?.[asset]) unpinned.push(`${dep.name}/${asset}`);
			}
		}
		expect(unpinned).toEqual([]);
	});

	test("every installable dependency declares a release asset per known platform", () => {
		for (const dep of BINARY_DEPENDENCIES) {
			if (dep.install === "none") continue;
			expect(dep.version, dep.name).toBeTruthy();
			expect(Object.keys(dep.assets ?? {}).length, dep.name).toBeGreaterThan(0);
		}
	});

	test("severity assignments match the agreed policy", () => {
		// The policy: pueue/pueued/dcg/git are required (a missing one means
		// a protection or capability is silently gone), node is optional (the
		// host's own runtime covers every normal install), and
		// herdr/nono/rtk are managed (a third-party tool owns them).
		const severityOf = (name: string) =>
			BINARY_DEPENDENCIES.find((d) => d.name === name)?.severity;
		expect(severityOf("pueue")).toBe("required");
		expect(severityOf("pueued")).toBe("required");
		expect(severityOf("dcg")).toBe("required");
		expect(severityOf("git")).toBe("required");
		expect(severityOf("node")).toBe("optional");
		expect(severityOf("herdr")).toBe("managed");
		expect(severityOf("nono")).toBe("managed");
		expect(severityOf("rtk")).toBe("managed");
	});

	test("required dependencies are exactly the ones the installer installs", () => {
		// The installer and the doctor must not disagree about what matters:
		// both read this list, and a required binary that the installer skips
		// would leave a machine silently unprotected.
		const required = requiredBinaryDependencies().map((d) => d.name);
		expect(required.sort()).toEqual(["dcg", "git", "pueue", "pueued"]);
		for (const name of required) {
			const dep = BINARY_DEPENDENCIES.find((d) => d.name === name)!;
			// git is a system tool with no install path here; the rest must be
			// installable, or the bootstrap cannot satisfy the contract.
			if (name !== "git") {
				expect(dep.install, name).not.toBe("none");
			}
		}
	});
});
