import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRunnerSdkLinks, packageRoot } from "./runner-sdk.ts";

// The runner child is a separate process: it resolves `@earendil-works/*`
// by walking node_modules up from runner.ts, and inherits none of the
// in-memory alias Pi's jiti loader gives the host. These tests pin the
// contract that makes that resolvable WITHOUT creating a second SDK copy:
// symlinks to the running Pi's release, tracked by version, with real
// directories left untouched.

const SDK_PACKAGES = ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"];

/** Build a fake managed install: <root>/current-version + releases/<v>/... */
function fakeManaged(root: string, version = "1.8.0", layout = "releases-v1"): string {
	const managed = path.join(root, "install");
	fs.mkdirSync(managed, { recursive: true });
	fs.writeFileSync(path.join(managed, "current-version"), `${version}\n`);
	fs.writeFileSync(
		path.join(managed, "managed-install.json"),
		JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout }),
	);
	const scope = path.join(managed, "releases", version, "node_modules", "@earendil-works");
	for (const name of SDK_PACKAGES) {
		fs.mkdirSync(path.join(scope, name), { recursive: true });
		fs.writeFileSync(path.join(scope, name, "package.json"), JSON.stringify({ name, version }));
	}
	return managed;
}

/** A package root whose node_modules is ours to fill. */
function fakePackage(root: string): string {
	const pkg = path.join(root, "pkg");
	fs.mkdirSync(pkg, { recursive: true });
	return pkg;
}

function withTmp<T>(fn: (dir: string) => T): T {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-sdk-"));
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("packageRoot", () => {
	test("is the package directory three levels above this module", () => {
		const root = packageRoot();
		expect(path.isAbsolute(root)).toBe(true);
		// subagents -> task-orchestrator -> extensions -> <pkg>, so the
		// package root is exactly three `..` from this module.
		expect(root).toBe(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."));
		const manifest = path.join(root, "package.json");
		expect(fs.existsSync(manifest)).toBe(true);
		expect(JSON.parse(fs.readFileSync(manifest, "utf8")).name).toBe("pi-extensions");
	});
});

describe("ensureRunnerSdkLinks", () => {
	test("aliases the running SDK into the package node_modules", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(result.version).toBe("1.8.0");
			const dest = path.join(pkg, "node_modules", "@earendil-works");
			for (const name of SDK_PACKAGES) {
				const link = path.join(dest, name);
				expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
				expect(fs.readlinkSync(link)).toBe(
					path.join(managed, "releases", "1.8.0", "node_modules", "@earendil-works", name),
				);
				// the alias points at a real package, so a child resolves it
				expect(fs.existsSync(path.join(link, "package.json"))).toBe(true);
			}
		});
	});

	test("leaves a real directory untouched instead of shadowing it", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			const pkg = fakePackage(dir);
			// A dev `bun install` / npm peer copy already put a REAL dir here.
			const real = path.join(pkg, "node_modules", "@earendil-works", "pi-tui");
			fs.mkdirSync(real, { recursive: true });
			fs.writeFileSync(path.join(real, "package.json"), "{\"name\":\"pi-tui\"}");

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(result.kept).toContain("pi-tui");
			expect(fs.lstatSync(real).isSymbolicLink()).toBe(false);
		});
	});

	test("repoints a stale link left by an earlier Pi version", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			const dest = path.join(pkg, "node_modules", "@earendil-works");
			fs.mkdirSync(dest, { recursive: true });
			const stale = path.join(dest, "pi-ai");
			// A real stale alias points into the managed releases tree (an
			// earlier Pi version), which is what this module owns and may
			// repoint.
			fs.symlinkSync(
				path.join(managed, "releases", "1.7.0", "node_modules", "@earendil-works", "pi-ai"),
				stale,
			);

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(fs.readlinkSync(stale)).toBe(
				path.join(managed, "releases", "1.8.0", "node_modules", "@earendil-works", "pi-ai"),
			);
		});
	});

	test("tracks the running version: a version bump repoints every link", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			expect(ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg).ok).toBe(true);

			// Pi updates to 1.9.0: new release tree, bumped current-version.
			fakeManaged(dir, "1.9.0");
			const bumped = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(bumped.ok).toBe(true);
			expect(bumped.version).toBe("1.9.0");
			for (const name of SDK_PACKAGES) {
				expect(fs.readlinkSync(path.join(pkg, "node_modules", "@earendil-works", name))).toContain("1.9.0");
			}
		});
	});

	test("is idempotent: a second call changes nothing", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			const pkg = fakePackage(dir);
			ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			const second = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(second.ok).toBe(true);
			expect(second.linked).toEqual([]);
			expect(second.kept?.sort()).toEqual([...SDK_PACKAGES].sort());
		});
	});

	test("no-ops without PI_MANAGED_INSTALL_ROOT (npm/Nix/dev installs)", () => {
		withTmp((dir) => {
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({}, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("PI_MANAGED_INSTALL_ROOT");
			// and it must not have created anything
			expect(fs.existsSync(path.join(pkg, "node_modules"))).toBe(false);
		});
	});

	test("refuses an unrecognised managed layout instead of guessing", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0", "releases-v2");
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("unsupported managed layout");
			expect(fs.existsSync(path.join(pkg, "node_modules"))).toBe(false);
		});
	});

	test("refuses a version that would escape the releases directory", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			fs.writeFileSync(path.join(managed, "current-version"), "../../etc\n");
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("invalid version");
		});
	});

	test("reports a missing SDK tree rather than creating broken links", () => {
		withTmp((dir) => {
			const managed = path.join(dir, "install");
			fs.mkdirSync(managed, { recursive: true });
			fs.writeFileSync(path.join(managed, "current-version"), "1.8.0\n");
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("SDK not found");
		});
	});
	test("refuses a version of '.' or '..' that would escape the releases directory", () => {
		// `path.join(root, "releases", "..")` resolves OUTSIDE releases while
		// still matching the launcher's charset, so the charset alone is not
		// the guarantee the comment claims.
		for (const version of [".", ".."]) {
			withTmp((dir) => {
				const managed = fakeManaged(dir);
				fs.writeFileSync(path.join(managed, "current-version"), `${version}\n`);
				const pkg = fakePackage(dir);
				const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
				expect(result.ok).toBe(false);
				expect(result.reason).toContain("invalid version");
				expect(fs.existsSync(path.join(pkg, "node_modules"))).toBe(false);
			});
		}
	});

	test("keeps a symlink the user created outside the managed releases tree", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			const dest = path.join(pkg, "node_modules", "@earendil-works");
			fs.mkdirSync(dest, { recursive: true });
			// A workspace link the user made on purpose, pointing elsewhere.
			const own = path.join(dir, "my-pi-ai");
			fs.mkdirSync(own, { recursive: true });
			const link = path.join(dest, "pi-ai");
			fs.symlinkSync(own, link);

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(result.kept).toContain("pi-ai");
			// The user's link is untouched, still pointing at their own tree.
			expect(fs.readlinkSync(link)).toBe(own);
		});
	});

	test("refuses to write through a symlinked node_modules", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			// A pnpm store link or workspace hoist: writing through it would
			// create and later remove aliases inside the link's target.
			const store = path.join(dir, "store-node_modules");
			fs.mkdirSync(store, { recursive: true });
			fs.symlinkSync(store, path.join(pkg, "node_modules"));

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(false);
			expect(result.reason).toContain("symlink");
			// Nothing was created in the link's target.
			expect(fs.readdirSync(store)).toEqual([]);
		});
	});

	test("refuses to write through a symlinked scope directory", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			const nodeModules = path.join(pkg, "node_modules");
			fs.mkdirSync(nodeModules, { recursive: true });
			const scopeTarget = path.join(dir, "scope-target");
			fs.mkdirSync(scopeTarget, { recursive: true });
			fs.symlinkSync(scopeTarget, path.join(nodeModules, "@earendil-works"));

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(false);
			expect(result.reason).toContain("symlink");
			expect(fs.readdirSync(scopeTarget)).toEqual([]);
		});
	});

	test("removes a managed alias for a package the current release dropped", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			const dest = path.join(pkg, "node_modules", "@earendil-works");
			fs.mkdirSync(dest, { recursive: true });
			// An alias from an earlier release for a package that is gone now.
			const stale = path.join(dest, "pi-old");
			fs.symlinkSync(path.join(managed, "releases", "1.7.0", "node_modules", "@earendil-works", "pi-old"), stale);

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(result.removed).toContain("pi-old");
			// Assert on the link entry itself. The alias is dangling (its
			// 1.7.0 target is never created), so `existsSync` stats the
			// missing target and is false even when the link is still on
			// disk - the test would pass with reconcile broken.
			expect(() => fs.lstatSync(stale)).toThrow();
		});
	});

	test("keeps a real directory for a package the current release dropped", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir, "1.8.0");
			const pkg = fakePackage(dir);
			const dest = path.join(pkg, "node_modules", "@earendil-works");
			fs.mkdirSync(dest, { recursive: true });
			const real = path.join(dest, "pi-old");
			fs.mkdirSync(real, { recursive: true });

			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

			expect(result.ok).toBe(true);
			expect(fs.existsSync(real)).toBe(true);
			expect(fs.lstatSync(real).isSymbolicLink()).toBe(false);
		});
	});

	test("refuses an install whose managed-install.json marker is malformed", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			fs.writeFileSync(path.join(managed, "managed-install.json"), "{ not json");
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("unsupported managed layout");
			expect(fs.existsSync(path.join(pkg, "node_modules"))).toBe(false);
		});
	});

	test("refuses an install whose marker is missing its kind or schema", () => {
		withTmp((dir) => {
			const managed = fakeManaged(dir);
			fs.writeFileSync(
				path.join(managed, "managed-install.json"),
				JSON.stringify({ layout: "releases-v1" }),
			);
			const pkg = fakePackage(dir);
			const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
			expect(result.ok).toBe(false);
			expect(result.reason).toContain("unsupported managed layout");
		});
	});
});

	describe("ownership checks resolve a link from its own directory", () => {
		test("keeps a relative user link that only looks owned from some other cwd", () => {
			withTmp((dir) => {
				const managed = fakeManaged(dir, "1.8.0");
				const pkg = fakePackage(dir);
				const dest = path.join(pkg, "node_modules", "@earendil-works");
				fs.mkdirSync(dest, { recursive: true });
				const link = path.join(dest, "pi-ai");
				// A relative target. Read from `dest` it lands in the user's own
				// tree; read from `managed` (the cwd below) the same text resolves
				// under releases/, so a cwd-based ownership check calls it an
				// alias of ours and repoints the user's link.
				const relative = path.join("releases", "1.7.0", "node_modules", "@earendil-works", "pi-ai");
				fs.symlinkSync(relative, link);

				const before = process.cwd();
				process.chdir(managed);
				try {
					const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);
					expect(result.ok).toBe(true);
					expect(result.kept).toContain("pi-ai");
					expect(result.linked).not.toContain("pi-ai");
					// Still the user's relative link, not repointed at the release.
					expect(fs.readlinkSync(link)).toBe(relative);
				} finally {
					process.chdir(before);
				}
			});
		});

		test("still repoints a relative alias this module owns", () => {
			withTmp((dir) => {
				const managed = fakeManaged(dir, "1.8.0");
				const pkg = fakePackage(dir);
				const dest = path.join(pkg, "node_modules", "@earendil-works");
				fs.mkdirSync(dest, { recursive: true });
				const link = path.join(dest, "pi-ai");
				fs.symlinkSync(
					path.relative(dest, path.join(managed, "releases", "1.7.0", "node_modules", "@earendil-works", "pi-ai")),
					link,
				);

				const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, pkg);

				expect(result.ok).toBe(true);
				expect(result.linked).toContain("pi-ai");
				expect(fs.readlinkSync(link)).toBe(
					path.join(managed, "releases", "1.8.0", "node_modules", "@earendil-works", "pi-ai"),
				);
			});
		});
	});

	describe("reason text is safe to show", () => {
		test("strips escapes and folds a hostile version file to one line", () => {
			withTmp((dir) => {
				const managed = fakeManaged(dir);
				fs.writeFileSync(
					path.join(managed, "current-version"),
					"\u001b[31mevil\u001b[0m\nforged line\n",
				);
				const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, fakePackage(dir));
				expect(result.ok).toBe(false);
				expect(result.reason).not.toContain("\u001b");
				expect(result.reason).not.toContain("\n");
				expect(result.reason).toBe("invalid version: evil forged line");
			});
		});

		test("strips escapes from a hostile layout marker", () => {
			withTmp((dir) => {
				const managed = path.join(dir, "install");
				fs.mkdirSync(managed, { recursive: true });
				fs.writeFileSync(path.join(managed, "current-version"), "1.8.0\n");
				fs.writeFileSync(
					path.join(managed, "managed-install.json"),
					JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "\u001b]0;pwned\u0007bad" }),
				);
				const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, fakePackage(dir));
				expect(result.ok).toBe(false);
				expect(result.reason).toContain("unsupported managed layout");
				expect(result.reason).not.toContain("\u001b");
				expect(result.reason).not.toContain("\u0007");
			});
		});

		test("sanitises a path quoted by a thrown error", () => {
			withTmp((dir) => {
				const managed = fakeManaged(dir, "1.8.0");
				// ESC and newline are both legal in a POSIX filename. Forcing
				// mkdirSync to throw makes its message quote the destination
				// path verbatim - the catch-all's only input, and the one reason
				// path that does not go through the safeText calls above.
				const hostile = path.join(dir, "pkg\u001b[31m\nforged");
				fs.mkdirSync(path.join(hostile, "node_modules"), { recursive: true });
				fs.writeFileSync(path.join(hostile, "node_modules", "@earendil-works"), "x");

				const result = ensureRunnerSdkLinks({ PI_MANAGED_INSTALL_ROOT: managed }, hostile);

				expect(result.ok).toBe(false);
				expect(result.reason).toContain("EEXIST");
				expect(result.reason).toContain("forged");
				expect(result.reason).not.toContain("\u001b");
				expect(result.reason).not.toContain("\n");
			});
		});
	});
