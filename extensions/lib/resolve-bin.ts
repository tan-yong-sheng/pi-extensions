import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import type { BinaryDependency } from "./binary-deps.ts";

export interface ResolveExecutableOptions {
	envVar?: string;
	names: string | readonly string[];
	candidates?: readonly string[];
	/**
	 * Look only at the environment override and PATH.
	 *
	 * A consumer that spawns a bare name cannot use a copy that lives in a
	 * Pi-managed bin directory: the shell would not find it. `pathOnly`
	 * keeps the resolution honest for such a consumer.
	 */
	pathOnly?: boolean;
	/**
	 * Reject a candidate the consumer cannot actually use, and keep searching.
	 *
	 * PATH lookup returns the first file it finds, which on Windows may be a
	 * batch file (`.cmd`) that a spawn without a shell cannot launch. Without
	 * this the caller would take that first hit, reject it, and give up -
	 * reporting "not found" even though a runnable copy sits later on PATH.
	 * Returning true keeps the candidate; returning false continues the search.
	 */
	accept?: (path: string) => boolean;
}

function commandNames(names: string | readonly string[]): string[] {
	const values = typeof names === "string" ? [names] : [...names];
	if (process.platform !== "win32") return values;

	const expanded: string[] = [];
	for (const value of values) {
		expanded.push(value);
		if (!/\.(?:exe|cmd|bat)$/i.test(value)) {
			expanded.push(`${value}.exe`, `${value}.cmd`, `${value}.bat`);
		}
	}
	return expanded;
}

/**
 * Whether a file name carries an extension Windows runs.
 *
 * `PATHEXT` lists the script and command types the shell executes, so a
 * `.exe` file runs and a `.txt` file does not.
 *
 * Batch files (`.bat`, `.cmd`) are excluded on purpose: a consumer that
 * spawns without a shell cannot launch a batch file - it needs `cmd.exe`.
 * Selecting one would fail to spawn and the caller would fail open, so a
 * batch file is not something that can be run this way.
 */
export function hasRunnableExtension(extension: string, pathext?: string): boolean {
	const suffix = extension.toLowerCase();
	if (suffix === "") return false;
	if (suffix === ".bat" || suffix === ".cmd") return false;
	const list = (pathext ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	return list.includes(suffix);
}

/**
 * Whether a DOS header and the signature behind it make a PE image.
 *
 * The DOS header starts with `MZ`, but that alone proves nothing: every DOS
 * executable carries it too. The PE signature `PE\0\0` sits at the offset the
 * header's `e_lfanew` field names, so both have to be checked.
 */
export function isPeImage(dosHeader: Buffer, signature: Buffer): boolean {
	if (dosHeader.length < 0x40) return false;
	if (dosHeader[0] !== 0x4d || dosHeader[1] !== 0x5a) return false;
	return signature.length >= 4 && signature.readUInt32LE(0) === 0x00004550;
}

/**
 * Whether Windows would run this file.
 *
 * `isRunnable` proves only that a file exists there (Node's `X_OK` is a no-op
 * on Windows), while a spawn needs something it can execute: a PE binary, or
 * a script type the shell runs. A plain data file would pass the existence
 * check and then fail to launch, so the file has to be checked further.
 */
export function isWindowsRunnable(path: string): boolean {
	if (hasRunnableExtension(extname(basename(path)))) return true;
	// A PE binary runs whatever its extension is, so check the header.
	try {
		return isPeImageFile(path);
	} catch {
		return false;
	}
}

/**
 * Read the DOS header, then the signature at the offset it declares.
 *
 * A large DOS stub pushes `e_lfanew` far past any fixed prefix, and PE sets no
 * limit on it, so the signature is read at its own offset rather than from a
 * prefix buffer. Reading four bytes positionally means an offset chosen by the
 * file never becomes an allocation.
 */
function isPeImageFile(path: string): boolean {
	const handle = openSync(path, "r");
	try {
		const dos = Buffer.alloc(0x40);
		if (readSync(handle, dos, 0, dos.length, 0) < dos.length) return false;
		if (dos[0] !== 0x4d || dos[1] !== 0x5a) return false;
		const signature = Buffer.alloc(4);
		const read = readSync(handle, signature, 0, 4, dos.readUInt32LE(0x3c));
		return isPeImage(dos, signature.subarray(0, read));
	} finally {
		closeSync(handle);
	}
}

/**
 * Resolve a Windows file path to the file `spawn` would actually run.
 *
 * `CreateProcess` appends `.exe` to a file name that carries no extension, so
 * `C:\\Tools\\dcg` runs `C:\\Tools\\dcg.exe`. Checking only the path as written
 * would reject an override that works, which silently uninstalls the guard.
 *
 * Returns null when nothing at that path can be run, so the caller falls
 * through to the ordinary lookup.
 */
export function windowsExecutablePath(path: string): string | null {
	if (isRunnable(path) && isWindowsRunnable(path)) return path;
	// Only `.exe` is appended: the extension is what CreateProcess adds, and
	// an extension that is already there is never replaced.
	if (extname(path) !== "") return null;
	const completed = `${path}.exe`;
	return isRunnable(completed) && isWindowsRunnable(completed) ? completed : null;
}

/**
 * Whether a path names a file that can actually be executed.
 *
 * On POSIX this checks the executable bit. On Windows Node's `X_OK` is a
 * no-op, so the check degrades to "the path exists and is a regular file" -
 * it does NOT prove the file is something Windows would run. A caller that
 * needs that guarantee has to check the file type itself.
 *
 * Exported so callers that accept an explicit path override can check it
 * before using it, instead of handing a spawn call a path that cannot run.
 */
export function isRunnable(path: string): boolean {
	try {
		accessSync(
			path,
			process.platform === "win32" ? constants.F_OK : constants.X_OK,
		);
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

function platformBinDirs(): string[] {
	const home = homedir();
	const dirs = [join(home, ".local", "bin"), join(home, "bin")];

	if (process.platform === "darwin") {
		dirs.push("/opt/homebrew/bin", "/usr/local/bin");
	} else if (process.platform === "win32") {
		const programFiles = process.env.ProgramFiles;
		const localAppData = process.env.LOCALAPPDATA;
		const appData = process.env.APPDATA;
		const userProfile = process.env.USERPROFILE || home;
		if (programFiles) dirs.push(join(programFiles, "bin"));
		if (localAppData) dirs.push(join(localAppData, "Programs"));
		if (appData) dirs.push(join(appData, "npm"));
		dirs.push(join(userProfile, "AppData", "Roaming", "npm"));
	} else {
		dirs.push("/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin", "/usr/bin");
	}

	return dirs;
}

function pathLookup(name: string, accept: (path: string) => boolean): string | null {
	const resolver = process.platform === "win32" ? "where.exe" : "which";
	try {
		const output = execFileSync(resolver, [name], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			env: process.env,
		});
		for (const line of output.split(/\r?\n/)) {
			const candidate = line.trim();
			if (candidate && isRunnable(candidate) && accept(candidate)) return candidate;
		}
	} catch {
		// PATH lookup is best effort. Explicit candidates remain deterministic.
	}
	return null;
}

/**
 * Resolve a CLI or stdio-MCP executable without assuming a package manager or
 * operating system. An explicit environment override wins, followed by known
 * user/system bin directories and finally PATH lookup.
 */
export function resolveExecutable(
	options: ResolveExecutableOptions,
): string | null {
	const names = commandNames(options.names);
	const accept = options.accept ?? (() => true);
	const override = options.envVar
		? process.env[options.envVar]?.trim()
		: undefined;
	if (override && isRunnable(override) && accept(override)) return override;

	const candidates = options.pathOnly
		? []
		: [
				...(options.candidates ?? []),
				...platformBinDirs().flatMap((dir) => names.map((name) => join(dir, name))),
			];
	for (const candidate of candidates) {
		if (isRunnable(candidate) && accept(candidate)) return candidate;
	}

	const pathEntries = (process.env.PATH || "").split(delimiter).filter(Boolean);
	for (const name of names) {
		for (const dir of pathEntries) {
			const candidate = join(dir, name);
			if (isRunnable(candidate) && accept(candidate)) return candidate;
		}
		const resolved = pathLookup(name, accept);
		if (resolved) return resolved;
	}
	return null;
}

/**
 * Resolve a binary the way a consumer that spawns its bare name does: the
 * environment override, then PATH only. A consumer that spawns `gh` cannot use
 * a copy found in a Pi-managed bin directory, so reporting one would claim a
 * capability the consumer does not have.
 */
export function resolveOnPath(
	options: ResolveExecutableOptions,
): string | null {
	return resolveExecutable({ ...options, pathOnly: true });
}

/** The part of a declared dependency that decides where its binary is found. */
export type DependencyLookup = Pick<
	BinaryDependency,
	"name" | "envVar" | "alternatives" | "lookup"
>;

/**
 * Resolve a declared dependency through the seam its consumer uses, so every
 * report (doctor, session warnings) agrees with runtime behaviour.
 */
export function resolveDependency(dep: DependencyLookup): string | null {
	const options: ResolveExecutableOptions = dep.envVar
		? { envVar: dep.envVar, names: dep.name }
		: { names: [dep.name, ...(dep.alternatives ?? [])] };
	return dep.lookup === "path" ? resolveOnPath(options) : resolveExecutable(options);
}
