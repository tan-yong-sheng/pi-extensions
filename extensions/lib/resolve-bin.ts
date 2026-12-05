import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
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

function pathLookup(name: string): string | null {
	const resolver = process.platform === "win32" ? "where.exe" : "which";
	try {
		const output = execFileSync(resolver, [name], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			env: process.env,
		});
		for (const line of output.split(/\r?\n/)) {
			const candidate = line.trim();
			if (candidate && isRunnable(candidate)) return candidate;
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
	const override = options.envVar
		? process.env[options.envVar]?.trim()
		: undefined;
	if (override && isRunnable(override)) return override;

	const candidates = options.pathOnly
		? []
		: [
				...(options.candidates ?? []),
				...platformBinDirs().flatMap((dir) => names.map((name) => join(dir, name))),
			];
	for (const candidate of candidates) {
		if (isRunnable(candidate)) return candidate;
	}

	const pathEntries = (process.env.PATH || "").split(delimiter).filter(Boolean);
	for (const name of names) {
		for (const dir of pathEntries) {
			const candidate = join(dir, name);
			if (isRunnable(candidate)) return candidate;
		}
		const resolved = pathLookup(name);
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
