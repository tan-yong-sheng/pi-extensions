/**
 * Install the external binaries the extensions need, on a machine that has no
 * Homebrew.
 *
 * The recipes come from `lib/binary-deps.ts`, so the install list and the
 * doctor's report cannot disagree about what is required.
 *
 *   bun run lib/install-deps.ts            # install required binaries
 *   bun run lib/install-deps.ts --dry-run  # print what would happen
 *   bun run lib/install-deps.ts --include-managed
 *   bun run lib/install-deps.ts --postinstall  # package lifecycle: report, never fail
 *
 * Every download is verified against the SHA-256 pinned in the contract before
 * it is placed on disk. A mismatch aborts that binary and leaves the existing
 * one alone.
 *
 * Exit codes: 0 everything required is present, 1 a required binary could not
 * be installed, 2 usage error.
 */
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	writeFileSync,
	chmodSync,
	rmSync,
	readFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { resolveExecutable } from "./resolve-bin.ts";
import {
	BINARY_DEPENDENCIES,
	type BinaryDependency,
	requiredBinaryDependencies,
} from "./binary-deps.ts";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
	console.log(
		[
			"Usage: bun run lib/install-deps.ts [--dry-run] [--include-managed] [--only <name>] [--postinstall]",
			"",
			"  --dry-run          report what would be installed, change nothing",
			"  --include-managed  also install third-party-managed binaries (none defined today)",
			"  --only <name>      install just one binary, whatever its severity",
			"  --postinstall      package lifecycle mode: exit 0 even when a binary fails",
			"",
			"Downloads are sha256-verified against the pins in lib/binary-deps.ts.",
		].join("\n"),
	);
	process.exit(0);
}

// Validate the option list before anything is selected or installed. A typo
// such as --dry-rnu used to be ignored, which turned a requested preview into
// a real install — including the sudo dpkg path. A malformed invocation must
// stop here, not halfway through.
const KNOWN_FLAGS = new Set(["--dry-run", "--include-managed", "--only", "--postinstall", "--help", "-h"]);
const unknown = args.filter((a) => a.startsWith("-") && !KNOWN_FLAGS.has(a));
if (unknown.length > 0) {
	console.error(`Unknown option: ${unknown.join(", ")}`);
	console.error("Usage: bun run lib/install-deps.ts [--dry-run] [--include-managed] [--only <name>] [--postinstall]");
	process.exit(2);
}

const dryRun = args.includes("--dry-run");
const includeManaged = args.includes("--include-managed");
const postinstall = args.includes("--postinstall");
const onlyIndex = args.indexOf("--only");
if (onlyIndex >= 0 && (!args[onlyIndex + 1] || args[onlyIndex + 1]!.startsWith("--"))) {
	console.error("--only requires a dependency name");
	process.exit(2);
}
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined;

if (process.env.PI_EXTENSIONS_SKIP_DEPS === "1") {
	console.log("[install-deps] PI_EXTENSIONS_SKIP_DEPS=1; skipping dependency setup");
	process.exit(0);
}

const PLATFORM = `${process.platform}-${normalizeArch(process.arch)}`;
const BIN_DIR = join(homedir(), ".local", "bin");

/**
 * Bun and Node report `x64` where the release assets say `x86_64`, and
 * `aarch64` where some assets say `arm64`. Normalise to the asset naming.
 */
function normalizeArch(arch: string): string {
	if (arch === "x64") return "x86_64";
	if (arch === "arm64") return "aarch64";
	return arch;
}

/**
 * The release asset for this platform, or undefined when the contract has no
 * asset for it (an unsupported platform, or a binary installed by other means).
 */
function assetFor(dep: BinaryDependency): string | undefined {
	const assets = dep.assets ?? {};
	return assets[PLATFORM];
}

function releaseUrl(dep: BinaryDependency, asset: string): string {
	return `${dep.source}/releases/download/${dep.version}/${asset}`;
}

/** spawnSync wrapper — Bun.spawnSync made this file bun-only; node runs it too. */
function runHelper(command: string, commandArgs: string[]): { code: number; stderr: string } {
	const proc = spawnSync(command, commandArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (proc.error) return { code: 127, stderr: proc.error.message };
	return { code: proc.status ?? 1, stderr: proc.stderr ?? "" };
}

async function download(url: string): Promise<Uint8Array> {
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

async function sha256Hex(data: Uint8Array): Promise<string> {
	// Copy into a plain ArrayBuffer: crypto.subtle.digest rejects the
	// ArrayBufferLike generic that a Uint8Array view carries.
	const copy = new Uint8Array(data.byteLength);
	copy.set(data);
	const digest = await crypto.subtle.digest("SHA-256", copy);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface InstallOutcome {
	name: string;
	status: "installed" | "present" | "skipped" | "failed" | "dry-run";
	detail: string;
}

async function installGithubRelease(dep: BinaryDependency, asset: string): Promise<InstallOutcome> {
	const expected = dep.sha256?.[asset];
	if (!expected) {
		return {
			name: dep.name,
			status: "failed",
			detail: `no sha256 pin for asset ${asset} — refusing to install unverified`,
		};
	}
	const url = releaseUrl(dep, asset);
	const data = await download(url);
	const actual = await sha256Hex(data);
	if (actual !== expected) {
		return {
			name: dep.name,
			status: "failed",
			detail: `sha256 mismatch for ${asset}: expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`,
		};
	}

	// dcg ships a .tar.xz containing a single `dcg` binary; everything else in
	// this contract ships the raw executable.
	let payload = data;
	if (asset.endsWith(".tar.xz")) {
		// The archive is staged in a private directory, not in a predictable
		// path in shared /tmp: another local user could otherwise swap the
		// archive between the checksum above and the extraction below, and
		// the payload would no longer be the payload that was verified.
		const tmpDir = mkdtempSync(join(tmpdir(), "install-deps-"));
		try {
			const tmp = join(tmpDir, `${dep.name}.tar.xz`);
			writeFileSync(tmp, data, { mode: 0o600 });
			const out = runHelper("tar", ["-xJf", tmp, "-C", tmpDir]);
			if (out.code !== 0) {
				return { name: dep.name, status: "failed", detail: `tar failed: ${out.stderr}` };
			}
			const extracted = join(tmpDir, dep.name);
			if (!existsSync(extracted)) {
				return { name: dep.name, status: "failed", detail: `archive did not contain ${dep.name}` };
			}
			payload = new Uint8Array(readFileSync(extracted));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	}

	mkdirSync(BIN_DIR, { recursive: true });
	const target = join(BIN_DIR, dep.name);
	const staging = `${target}.new`;
	writeFileSync(staging, payload);
	chmodSync(staging, 0o755);
	renameSync(staging, target);
	return { name: dep.name, status: "installed", detail: target };
}

async function installGithubReleaseDeb(dep: BinaryDependency, asset: string): Promise<InstallOutcome> {
	const expected = dep.sha256?.[asset];
	if (!expected) {
		return {
			name: dep.name,
			status: "failed",
			detail: `no sha256 pin for asset ${asset} — refusing to install unverified`,
		};
	}
	const url = releaseUrl(dep, asset);
	const data = await download(url);
	const actual = await sha256Hex(data);
	if (actual !== expected) {
		return {
			name: dep.name,
			status: "failed",
			detail: `sha256 mismatch for ${asset}: expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`,
		};
	}

	const tmpDir = mkdtempSync(join(tmpdir(), "install-deps-"));
	const tmp = join(tmpDir, asset);
	writeFileSync(tmp, data, { mode: 0o600 });
	// The .deb installs a system-wide binary; dpkg-deb needs no root for the
	// extract step, but the install does. Report clearly instead of failing
	// silently if sudo is unavailable.
	//
	// The staging directory is owner-only and uniquely named, and it stays
	// private for the whole sudo dpkg -i: a predictable path in shared /tmp
	// could be replaced by another local user between the checksum check and
	// the moment root opens the package.
	const extractDir = join(tmpDir, "extract");
	mkdirSync(extractDir, { recursive: true });
	try {
		const ex = runHelper("dpkg-deb", ["-x", tmp, extractDir]);
		if (ex.code !== 0) {
			return {
				name: dep.name,
				status: "failed",
				detail: `dpkg-deb extract failed: ${ex.stderr.trim() || "dpkg-deb missing"}`,
			};
		}
		const binary = join(extractDir, "usr", "bin", dep.name);
		if (!existsSync(binary)) {
			return { name: dep.name, status: "failed", detail: `deb did not contain usr/bin/${dep.name}` };
		}
		const install = runHelper("sudo", ["dpkg", "-i", tmp]);
		if (install.code !== 0) {
			return {
				name: dep.name,
				status: "failed",
				detail: `dpkg -i failed (needs sudo): ${install.stderr.trim().slice(0, 120)}`,
			};
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
	return { name: dep.name, status: "installed", detail: `/usr/bin/${dep.name}` };
}

async function install(dep: BinaryDependency): Promise<InstallOutcome> {
	const resolved = resolveExecutable(
		dep.envVar
			? { envVar: dep.envVar, names: dep.name }
			: { names: [dep.name, ...(dep.alternatives ?? [])] },
	);
	if (resolved) {
		return { name: dep.name, status: "present", detail: resolved };
	}
	if (dep.install === "none") {
		// A required dependency we cannot install is a failure, not a skip:
		// the contract promises the required set is present, and reporting
		// success on a machine without git would break that promise.
		return {
			name: dep.name,
			status: dep.severity === "required" ? "failed" : "skipped",
			detail: "no automated install path — install by hand",
		};
	}
	const asset = assetFor(dep);
	if (!asset) {
		return {
			name: dep.name,
			status: dep.severity === "required" ? "failed" : "skipped",
			detail: `no release asset for platform ${PLATFORM}`,
		};
	}
	if (dryRun) {
		return { name: dep.name, status: "dry-run", detail: releaseUrl(dep, asset) };
	}
	try {
		if (dep.install === "github-release") return await installGithubRelease(dep, asset);
		if (dep.install === "github-release-deb") return await installGithubReleaseDeb(dep, asset);
		return { name: dep.name, status: "skipped", detail: `unknown install method ${dep.install}` };
	} catch (err) {
		return {
			name: dep.name,
			status: "failed",
			detail: err instanceof Error ? err.message : String(err),
		};
	}
}

let targets = requiredBinaryDependencies();
if (includeManaged) {
	targets = BINARY_DEPENDENCIES.filter((d) => d.severity !== "optional");
}
if (only) {
	// --only names one binary directly, so it resolves against the whole
	// contract rather than the severity-filtered set. Asking for a managed
	// binary by name is an explicit request; requiring --include-managed as
	// well would make the flag reject a name the user just typed.
	const match = BINARY_DEPENDENCIES.find((d) => d.name === only);
	if (!match) {
		console.error(`No dependency named "${only}"`);
		console.error(
			`Known: ${BINARY_DEPENDENCIES.map((d) => d.name).join(", ")}`,
		);
		process.exit(2);
	}
	targets = [match];
}

console.log(
	dryRun
		? "=== Install plan (dry run) ==="
		: "=== Installing extension binary dependencies ===",
);
console.log(`  platform: ${PLATFORM}`);
console.log(`  bin dir : ${BIN_DIR}`);
console.log("");

const outcomes: InstallOutcome[] = [];
for (const dep of targets) {
	const outcome = await install(dep);
	outcomes.push(outcome);
	const mark =
		outcome.status === "installed" || outcome.status === "present"
			? "[ok]  "
			: outcome.status === "dry-run"
				? "[plan]"
				: outcome.status === "skipped"
					? "[skip]"
					: "[FAIL]";
	console.log(`  ${mark} ${outcome.name.padEnd(8)} ${outcome.detail}`);
}

console.log("");
const failed = outcomes.filter((o) => o.status === "failed");
const installed = outcomes.filter((o) => o.status === "installed");
console.log(`  installed: ${installed.length}, failed: ${failed.length}`);
if (failed.length > 0) {
	console.error("");
	console.error(`Failed to install: ${failed.map((f) => f.name).join(", ")}`);
	if (postinstall) {
		console.warn("[install-deps] postinstall continues; run `bun run doctor` for the remaining gaps");
		process.exit(0);
	}
	process.exit(1);
}
process.exit(0);
