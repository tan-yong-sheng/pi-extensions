import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * install.sh shells out to `pi`, `git` and `bun`. These tests run the real
 * script against stub executables so the package-directory lookup is pinned
 * without depending on Pi's real output format or on this machine's tooling.
 */

const INSTALL_SH = join(import.meta.dir, "..", "..", "install.sh");

const PI_STUB = `#!/bin/sh
case "$1" in
  --version) echo "1.8.0"; exit 0 ;;
  install) echo "installed: $2"; exit 0 ;;
  list) cat "$PI_LIST_FILE"; exit 0 ;;
esac
exit 0
`;

const GIT_STUB = `#!/bin/sh
case "$1" in
  --version) echo "git version 2.43.0"; exit 0 ;;
esac
exit 0
`;

const BUN_STUB = `#!/bin/sh
printf '%s\t%s\n' "$PWD" "$*" >> "$BUN_LOG"
exit 0
`;

type Harness = {
	root: string;
	bin: string;
	home: string;
	pkgDir: string;
	pkgDirExtra: string;
	listFile: string;
	bunLog: string;
};

const roots: string[] = [];

const REPO = "github.com/example/pi-extensions";

function makeHarness(): Harness {
	const root = mkdtempSync(join(tmpdir(), "install-sh-"));
	roots.push(root);
	const bin = join(root, "bin");
	const home = join(root, "home");
	const pkgDir = join(home, ".pi", "agent", "git", "github.com", "example", "pi-extensions");
	const pkgDirExtra = `${pkgDir}-extra`;
	mkdirSync(join(pkgDir, "extensions"), { recursive: true });
	mkdirSync(join(pkgDirExtra, "extensions"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	mkdirSync(home, { recursive: true });

	const listFile = join(root, "pi-list.txt");
	const bunLog = join(root, "bun.log");
	writeFileSync(listFile, "");

	for (const [name, body] of [["pi", PI_STUB], ["git", GIT_STUB], ["bun", BUN_STUB]] as const) {
		const path = join(bin, name);
		writeFileSync(path, body);
		chmodSync(path, 0o755);
	}

	return { root, bin, home, pkgDir, pkgDirExtra, listFile, bunLog };
}

function writePiList(h: Harness, content: string) {
	writeFileSync(h.listFile, content);
}

function runInstall(h: Harness) {
	const env: Record<string, string> = {
		HOME: h.home,
		PATH: `${h.bin}:/usr/bin:/bin`,
		PI_LIST_FILE: h.listFile,
		BUN_LOG: h.bunLog,
		PI_EXTENSIONS_REPO: REPO,
	};
	return spawnSync("sh", [INSTALL_SH], { env, encoding: "utf8" });
}

function bunLog(h: Harness): string {
	return existsSync(h.bunLog) ? readFileSync(h.bunLog, "utf8") : "";
}

afterEach(() => {
	while (roots.length > 0) {
		const root = roots.pop();
		if (root) rmSync(root, { recursive: true, force: true });
	}
});

describe("install.sh package directory lookup", () => {
	it("resolves the checkout by path when the source line carries credentials and another ref", () => {
		const h = makeHarness();
		// The lookalike is listed FIRST on purpose: a matcher that accepts a
		// substring instead of the full path suffix would grab it and the
		// assertions below would fail. With the real entry first, awk exits
		// before ever reaching the lookalike and the test proves nothing.
		writePiList(
			h,
			[
				"User packages:",
				"  git:github.com/example/pi-extensions-extra",
				`    ${h.pkgDirExtra}`,
				"  git:git@github.com:example/pi-extensions@feat/other-ref",
				`    ${h.pkgDir}`,
				"",
			].join("\n"),
		);
		const res = runInstall(h);
		const stdout = res.stdout ?? "";

		expect(res.status).toBe(0);
		// The credential-bearing source line must never reach the output.
		expect(stdout).not.toContain("git@github.com");
		expect(stdout).not.toContain("git:git@github.com:example/pi-extensions@feat/other-ref");
		expect(stdout).not.toContain("feat/other-ref");
		// The lookalike package must not be selected.
		expect(stdout).not.toContain("pi-extensions-extra");
		// The dependency install runs in the real checkout's extensions dir.
		expect(bunLog(h)).toContain(`${h.pkgDir}/extensions\trun install-deps`);
		expect(bunLog(h)).not.toContain(`${h.pkgDirExtra}/extensions`);
	});

	it("resolves the checkout for a clean source line", () => {
		const h = makeHarness();
		writePiList(
			h,
			["User packages:", "  git:github.com/example/pi-extensions@main", `    ${h.pkgDir}`, ""].join("\n"),
		);
		const res = runInstall(h);
		expect(res.status).toBe(0);
		expect(bunLog(h)).toContain(`${h.pkgDir}/extensions\trun install-deps`);
	});

	it("skips the dependency install when pi list has no matching checkout", () => {
		const h = makeHarness();
		writePiList(h, "No packages installed.\n");
		const res = runInstall(h);
		const stdout = res.stdout ?? "";

		expect(res.status).toBe(0);
		expect(stdout).toContain("could not locate the installed package directory; skipping dependency install");
		expect(bunLog(h)).toBe("");
	});
});
