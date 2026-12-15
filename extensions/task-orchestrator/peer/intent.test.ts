// intent.test.ts
//
// The intent a peer publishes about the work it is doing right now
// (ADR-0017): its shape, its bounds, and the rules that decide what it
// may say.

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import { validIntent, cleanIntent, intentPaths, sameIntent, turnIntent } from "./intent.ts";
import type { Peer } from "./protocol.ts";

function tempDir(prefix: string): string {
	return join(tmpdir(), `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
}

function host(name: string): PeerServiceHost {
	return {
		name,
		submit() {},
		canSubmit: () => true,
		authority: () => "authority",
		notify: () => {},
	};
}

function assistantMessage(text: string): unknown {
	return { role: "assistant", content: [{ type: "text", text }] };
}

describe("validIntent", () => {
	test("accepts a label with a timestamp and no paths", () => {
		expect(validIntent({ label: "refactoring the peer registry", at: 1 })).toBe(true);
	});

	test("accepts bounded paths", () => {
		expect(validIntent({ label: "work", paths: ["/tmp/a.ts", "/tmp/b.ts"], at: 1 })).toBe(true);
	});

	test("rejects a missing or empty label", () => {
		expect(validIntent({ at: 1 })).toBe(false);
		expect(validIntent({ label: "", at: 1 })).toBe(false);
	});

	test("rejects an over-long label", () => {
		expect(validIntent({ label: "x".repeat(121), at: 1 })).toBe(false);
	});

	test("rejects a label with a control character", () => {
		expect(validIntent({ label: "work\nnow", at: 1 })).toBe(false);
		expect(validIntent({ label: "work\rnow", at: 1 })).toBe(false);
		expect(validIntent({ label: "work\u0000now", at: 1 })).toBe(false);
	});

	test("rejects an over-long or control-carrying path", () => {
		expect(validIntent({ label: "work", paths: [`/tmp/${"x".repeat(200)}`], at: 1 })).toBe(false);
		expect(validIntent({ label: "work", paths: ["/tmp/a\u0000b.ts"], at: 1 })).toBe(false);
	});

	test("rejects a bad timestamp", () => {
		expect(validIntent({ label: "work", at: Number.NaN })).toBe(false);
		expect(validIntent({ label: "work", at: -1 })).toBe(false);
	});

	test("rejects a relative path", () => {
		// The published paths are absolute (ADR-0017): a relative one
		// would name a different file on every reader's machine.
		expect(validIntent({ label: "work", paths: ["a.ts"], at: 1 })).toBe(false);
	});

	test("rejects too many paths and a non-string path", () => {
		expect(validIntent({ label: "work", paths: ["a", "b", "c", "d", "e", "f"], at: 1 })).toBe(false);
		expect(validIntent({ label: "work", paths: [7], at: 1 })).toBe(false);
	});

	test("rejects a non-object", () => {
		expect(validIntent("work")).toBe(false);
		expect(validIntent(null)).toBe(false);
	});
});

describe("cleanIntent", () => {
	test("collapses a label to one clean line", () => {
		const cleaned = cleanIntent({ label: "  fixing\nthe registry  ", at: 5 });
		expect(cleaned?.label).toBe("fixing the registry");
		expect(cleaned?.at).toBe(5);
	});

	test("drops a label that cleans away to nothing", () => {
		expect(cleanIntent({ label: "\n\n", at: 5 })).toBeUndefined();
	});

	test("keeps paths verbatim and drops the empty and the over-long", () => {
		const long = `/tmp/${"x".repeat(200)}`;
		const cleaned = cleanIntent({ label: "work", paths: ["/tmp/a.ts", "", long], at: 5 });
		// A path is a name, not prose: cleaning it would name a different
		// file, so it is kept as written or dropped.
		expect(cleaned?.paths).toEqual(["/tmp/a.ts"]);
	});
});

describe("intentPaths", () => {
	test("resolves a relative path against the cwd", () => {
		expect(intentPaths(["src/a.ts"], "/tmp/work")).toEqual(["/tmp/work/src/a.ts"]);
	});

	test("drops a denied path", () => {
		const paths = intentPaths(["/home/u/.ssh/id_rsa", "/tmp/ok.ts"], "/tmp/work");
		expect(paths).toEqual(["/tmp/ok.ts"]);
	});

	test("drops a denied secret file by suffix", () => {
		expect(intentPaths(["/tmp/app/.env"], "/tmp/work")).toEqual([]);
	});

	test("names the file the tool wrote, not the spelling the model used", () => {
		// The SDK's file tools strip a leading `@` before they write, so
		// `@a.ts` is written to `a.ts`. The intent used to publish the raw
		// spelling resolved against the cwd, which named a file the
		// session never touched.
		expect(intentPaths(["@a.ts"], "/tmp/work")).toEqual(["/tmp/work/a.ts"]);
		expect(intentPaths(["a.ts"], "/tmp/work")).toEqual(["/tmp/work/a.ts"]);
	});

	test("drops a denied path the tool spelled with an at-prefix", () => {
		// The denylist matches on path segments, so the `@` used to add a
		// segment and hide the credential directory behind it.
		expect(intentPaths(["@.config/gh/hosts.yml"], "/tmp/work")).toEqual([]);
	});

	test("drops a spelling that names no path", () => {
		// The SDK's own file tool throws on a malformed `file://` URL, so
		// no file is written and the path names no work. Without the
		// drop, the path would reach the denylist as `undefined`.
		expect(intentPaths(["file://not a url/"], "/tmp/work")).toEqual([]);
		expect(intentPaths(["file://not a url/", "ok.ts"], "/tmp/work")).toEqual([
			"/tmp/work/ok.ts",
		]);
	});

	test("keeps at most five paths and drops duplicates", () => {
		const many = Array.from({ length: 8 }, (_, index) => `/tmp/f${index}.ts`);
		const paths = intentPaths([...many, "/tmp/f0.ts"], "/tmp/work");
		expect(paths).toHaveLength(5);
		expect(paths).toEqual(many.slice(0, 5));
	});

	test("drops an over-long path instead of truncating it", () => {
		// Truncation would cut the basename the denylist matches on and
		// publish a prefix of a secret instead.
		const longDenied = `${"/tmp/ok/".padEnd(190, "a")}.env`;
		expect(intentPaths([longDenied, "/tmp/ok.ts"], "/tmp/work")).toEqual(["/tmp/ok.ts"]);
	});

	test("bounds the resolved path, so the reader accepts it", () => {
		// A short relative path under a long cwd must not produce an
		// absolute path the reader rejects: that would hide the peer.
		const deepCwd = `/tmp/${"d".repeat(200)}`;
		expect(intentPaths(["a.ts"], deepCwd)).toEqual([]);
	});

	test("drops a secret file whatever its case", () => {
		// A file name folds everywhere, so `.ENV` is a secret on any
		// filesystem.
		expect(intentPaths(["/tmp/app/.ENV", "/tmp/ok.ts"], "/tmp/work")).toEqual(["/tmp/ok.ts"]);
	});

	test("folds a denied segment only where the filesystem does", () => {
		// `.SSH` is the same home as `.ssh` on macOS and Windows, and a
		// different directory on Linux - the same policy `pathKey` uses.
		// The intent resolves against the real platform, so the
		// expectation follows it rather than assuming one.
		const folds = process.platform === "darwin" || process.platform === "win32";
		expect(intentPaths(["/home/u/.SSH/id_rsa_copy", "/tmp/ok.ts"], "/tmp/work")).toEqual(
			folds ? ["/tmp/ok.ts"] : ["/home/u/.SSH/id_rsa_copy", "/tmp/ok.ts"],
		);
	});

	test("keeps a directory whose name is a denied file name", () => {
		// `credentials` as a directory is ordinary; only the file itself is
		// denied.
		expect(intentPaths(["/tmp/credentials/notes.md"], "/tmp/work")).toEqual(["/tmp/credentials/notes.md"]);
	});
});

describe("turnIntent", () => {
	test("uses the assistant's first line as the label", () => {
		const intent = turnIntent(assistantMessage("Shipping the rename fix\nmore detail"), [], 7, "/tmp/work");
		expect(intent?.label).toBe("Shipping the rename fix");
	});

	test("clamps the label to the intent bound", () => {
		const intent = turnIntent(assistantMessage("x".repeat(200)), [], 7, "/tmp/work");
		expect(intent?.label).toHaveLength(120);
		expect(validIntent(intent)).toBe(true);
	});
});

describe("sameIntent", () => {
	test("the same words about the same paths are the same intent", () => {
		expect(sameIntent({ label: "work", paths: ["/a"], at: 1 }, { label: "work", paths: ["/a"], at: 9 })).toBe(true);
	});

	test("different paths are a different intent", () => {
		expect(sameIntent({ label: "work", paths: ["/a"], at: 1 }, { label: "work", paths: ["/b"], at: 1 })).toBe(false);
	});

	test("sees a cleared intent as a change", () => {
		expect(sameIntent({ label: "work", at: 1 }, undefined)).toBe(false);
		expect(sameIntent(undefined, undefined)).toBe(true);
	});
});

describe("peer intent on the wire", () => {
	test("the registration carries the intent and a denied path never appears", async () => {
		const dir = tempDir("peer-intent-");
		const service: PeerService = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp", nameExplicit: true },
			host: host("alpha"),
		});
		try {
			await service.start();
			service.setIntent(
				{
					label: "rewriting the registry",
					paths: ["/tmp/work/a.ts", "/home/u/.ssh/id_rsa"],
					at: Date.now(),
				},
				1,
			);
			const registration = service.registration as Peer;
			expect(registration.intent?.label).toBe("rewriting the registry");
			expect(registration.intent?.paths).toEqual(["/tmp/work/a.ts"]);
			// A peer reading the file sees a valid intent.
			const read = service.registry.readPeer(service.registry.self.instanceId);
			expect(validIntent(read?.intent)).toBe(true);
		} finally {
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the peer listing carries the intent on its row", async () => {
		const dir = tempDir("peer-intent-");
		const alpha = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp", nameExplicit: true },
			host: host("alpha"),
		});
		const beta = createPeerService({
			agentDir: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp", nameExplicit: true },
			host: host("beta"),
		});
		try {
			await alpha.start();
			await beta.start();
			beta.setIntent({ label: "rewriting the registry", paths: ["/tmp/work/a.ts"], at: 1 }, 1);
			// The listing is the other place the intent text reaches a human,
			// so the wiring is asserted here and not only on the helper. A
			// service lists the *other* peers, so beta's row is what alpha sees.
			const text = alpha.status();
			expect(text).toContain("intent=rewriting the registry");
			// One row, one label: the paths belong to the overlay, not here.
			expect(text).not.toContain("/tmp/work/a.ts");

			// The self row carries its own intent too, or the reader's row is
			// the one row that looks like it published nothing.
			alpha.setIntent({ label: "reading the registry", at: 2 }, 2);
			expect(alpha.status()).toContain("This session:");
			expect(alpha.status().split("\n")[0]).toContain("intent=reading the registry");
		} finally {
			await alpha.stop();
			await beta.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an unchanged intent does not rewrite the registration", async () => {
		const dir = tempDir("peer-intent-");
		// The write is counted, not timed: a registration rewritten in the
		// same millisecond would keep `updatedAt` and pass a sleep-based
		// test while churning the file for every peer.
		let writes = 0;
		const service: PeerService = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp", nameExplicit: true },
			host: { ...host("alpha"), onStatus: () => { writes += 1; } },
		});
		try {
			await service.start();
			service.setIntent({ label: "work", paths: ["/tmp/a.ts"], at: 1 }, 1);
			const first = service.registration?.updatedAt;
			const before = writes;
			service.setIntent({ label: "work", paths: ["/tmp/a.ts"], at: 2 }, 2);
			expect(writes).toBe(before);
			expect(service.registration?.updatedAt).toBe(first);
		} finally {
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
