// denied-path.test.ts
//
// The denylist on its own (ADR-0013): the paths that must never reach a
// shared log.

import { describe, expect, test } from "bun:test";
import { isDeniedPath } from "./denied-path.ts";

describe("the denied paths", () => {
	test("a credential home is denied", () => {
		expect(isDeniedPath("/home/u/.ssh/config")).toBe(true);
		expect(isDeniedPath("/home/u/.gnupg/secring.gpg")).toBe(true);
		expect(isDeniedPath("/home/u/.aws/credentials")).toBe(true);
		expect(isDeniedPath("/etc/shadow")).toBe(true);
	});

	test("a secret file is denied", () => {
		expect(isDeniedPath("/home/u/project/.env")).toBe(true);
		expect(isDeniedPath("/home/u/project/.env.local")).toBe(true);
		expect(isDeniedPath("/home/u/project/server.pem")).toBe(true);
		expect(isDeniedPath("/home/u/project/id_rsa")).toBe(true);
		expect(isDeniedPath("/home/u/project/terraform.tfstate")).toBe(true);
		expect(isDeniedPath("/home/u/project/cert.jks")).toBe(true);
	});

	test("an ordinary path is not denied", () => {
		expect(isDeniedPath("/home/u/project/app.ts")).toBe(false);
		expect(isDeniedPath("/home/u/project/environment.ts")).toBe(false);
		expect(isDeniedPath("/home/u/project/notes.md")).toBe(false);
	});

	test("a denied segment matches whatever its case on macOS and Windows", () => {
		// macOS and Windows resolve paths case-insensitively, so `.SSH`
		// is the same home as `.ssh`. A case-sensitive comparison would
		// let the credential through on those systems.
		expect(isDeniedPath("/home/u/.SSH/id_rsa", "darwin")).toBe(true);
		expect(isDeniedPath("/home/u/.Ssh/config", "darwin")).toBe(true);
		expect(isDeniedPath("/home/u/.AWS/credentials", "win32")).toBe(true);
	});

	test("a denied segment keeps its case on a case-sensitive filesystem", () => {
		// On Linux `.SSH` is a different directory from `.ssh`, and an
		// ordinary directory called `.SSH` must still reach the log. The
		// same policy `pathKey` uses to decide whether two paths are one
		// file.
		expect(isDeniedPath("/work/.SSH/notes.md", "linux")).toBe(false);
		expect(isDeniedPath("/home/u/.ssh/config", "linux")).toBe(true);
		// The FILE name is still denied on its own, whatever the platform.
		expect(isDeniedPath("/home/u/.SSH/id_rsa", "linux")).toBe(true);
	});

	test("a secret FILE is denied whatever its case, everywhere", () => {
		// `.ENV` is a secret file wherever it lives, so the file name
		// and the suffix are folded on every platform. Denying it costs
		// one ordinary file and buys one fewer leak.
		expect(isDeniedPath("/home/u/project/.ENV", "linux")).toBe(true);
		expect(isDeniedPath("/home/u/project/server.PEM", "linux")).toBe(true);
		expect(isDeniedPath("/home/u/project/ID_RSA", "linux")).toBe(true);
	});

	test("a denied file name matches the file, not a directory of that name", () => {
		// `credentials` as a directory is ordinary; only the file is
		// secret. Matching the segment would deny every file under it.
		expect(isDeniedPath("/tmp/credentials/notes.md")).toBe(false);
		expect(isDeniedPath("/tmp/credentials")).toBe(true);
		expect(isDeniedPath("/tmp/passwd/notes.md")).toBe(false);
	});

	test("a denied file name is denied whatever the separator", () => {
		// `basename` splits on the platform separator only, so on Linux
		// `keys\id_rsa` reads as one name. The file name is the last
		// segment under either separator, so the rule holds for a path
		// written the other way.
		expect(isDeniedPath("keys\\id_rsa")).toBe(true);
		expect(isDeniedPath("C:\\Users\\u\\.git-credentials")).toBe(true);
		expect(isDeniedPath("keys\\id_rsa", "linux")).toBe(true);
		expect(isDeniedPath("keys\\ordinary.txt")).toBe(false);
	});

	test("a credential home inside .config is a directory, so its case follows the filesystem", () => {
		// `.CONFIG` is a different directory on a case-sensitive
		// filesystem, the same rule the denied segments follow.
		expect(isDeniedPath("/work/.CONFIG/GCLOUD/x", "linux")).toBe(false);
		expect(isDeniedPath("/work/.CONFIG/GCLOUD/x", "darwin")).toBe(true);
		expect(isDeniedPath("/work/.CONFIG/GH/HOSTS.YML", "linux")).toBe(false);
		expect(isDeniedPath("/work/.CONFIG/GH/HOSTS.YML", "win32")).toBe(true);
	});

	test("the file inside a credential home folds everywhere", () => {
		// The directory is the real one; only the file name's case differs,
		// and a secret file's case does not depend on the filesystem.
		expect(isDeniedPath("/home/u/.config/gh/HOSTS.YML", "linux")).toBe(true);
		expect(isDeniedPath("/home/u/.docker/CONFIG.JSON", "linux")).toBe(true);
	});

	test("a credential home is found at every place it appears", () => {
		// The first `.docker` is not the one that holds the file; the
		// second is. Matching only the first would let the real one
		// through.
		expect(isDeniedPath("/a/.docker/notes/.docker/config.json")).toBe(true);
		expect(isDeniedPath("/a/.config/gh/notes/.config/gh/hosts.yml")).toBe(true);
	});

	test("a credential home is found after a parent whose case changes its length", () => {
		// Lowercasing can change a string's length, so an offset taken
		// from the original path points at the wrong place in the folded
		// one. Matching by segment instead of by offset cannot drift.
		expect(isDeniedPath("/\u0130/.config/gh/HOSTS.YML", "linux")).toBe(true);
		expect(isDeniedPath("/\u0130/.docker/CONFIG.JSON", "linux")).toBe(true);
	});

	test("a credential home's file ends the path, it does not open a directory", () => {
		// `hosts.yml` here is a directory, not the credential file, so a
		// path under it is not the secret. The same reason a denied file
		// name only denies the file applies to the file inside a home.
		expect(isDeniedPath("/a/.config/gh/hosts.yml/notes.txt")).toBe(false);
		expect(isDeniedPath("/a/.config/gh/hosts.yml/notes.txt/.config/gh/other.md")).toBe(false);
		// Still denied: the file itself, with or without a trailing
		// separator.
		expect(isDeniedPath("/a/.config/gh/hosts.yml")).toBe(true);
		expect(isDeniedPath("/a/.config/gh/hosts.yml/")).toBe(true);
		// A home that denies the whole directory is unaffected: every path
		// under it is denied, whatever follows.
		expect(isDeniedPath("/a/.config/gcloud/notes.txt")).toBe(true);
	});

	test("a credential home must be whole segments", () => {
		// `.docker` inside a longer directory name is a different
		// directory, and the file inside it is not the credential.
		expect(isDeniedPath("/a/.docker-tools/config.json")).toBe(false);
		expect(isDeniedPath("/a/.config-old/gh/hosts.yml")).toBe(false);
	});
});
