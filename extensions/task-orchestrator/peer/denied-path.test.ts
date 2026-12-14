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

	test("a denied segment matches whatever its case", () => {
		// macOS and Windows resolve paths case-insensitively, so `.SSH`
		// is the same home as `.ssh`. A case-sensitive comparison would
		// let the credential through on those systems.
		expect(isDeniedPath("/home/u/.SSH/id_rsa")).toBe(true);
		expect(isDeniedPath("/home/u/.Ssh/config")).toBe(true);
		expect(isDeniedPath("/home/u/.AWS/credentials")).toBe(true);
	});

	test("a denied file name matches the file, not a directory of that name", () => {
		// `credentials` as a directory is ordinary; only the file is
		// secret. Matching the segment would deny every file under it.
		expect(isDeniedPath("/tmp/credentials/notes.md")).toBe(false);
		expect(isDeniedPath("/tmp/credentials")).toBe(true);
		expect(isDeniedPath("/tmp/passwd/notes.md")).toBe(false);
	});
});
