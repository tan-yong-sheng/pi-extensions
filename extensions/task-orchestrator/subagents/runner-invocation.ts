// runner-invocation.ts — parent-side resolution of the runner child process.
//
// Seam: callers learn getRunnerInvocation(args) → { ok, command, args } or
// { ok: false, reason } — the runner script followed by the SAME argv the
// `pi --mode json -p` child received, under a JS runtime that can execute
// it, or a refusal when no runtime can be found. Everything else — where
// runner.ts lives on disk, which runtime is picked — stays inside.
//
// Why a sibling module: this is pure node:path/fs resolution with no SDK
// touch, so it stays outside the ADR-0001 seam count and is unit-testable
// without loading the dispatch graph. subagent.ts stays the only importer.

import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExecutable } from "../../lib/resolve-bin.ts";

/** Absolute path of the runner child — a sibling of this module, resolved
 * from the loaded file URL so it survives a host /reload and any cwd the
 * dispatch caller happens to run in. Never process.argv[1]: that is the
 * extension host's entry script (and a virtual /$bunfs/root path under a
 * compiled host), not ours. */
export function runnerScriptPath(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "runner.ts");
}

// Same runtime family getPiInvocation recognizes as a generic JS runtime.
const JS_RUNTIME = /^(node|bun)(\.exe)?$/;

/** The Node.js floor that can strip TypeScript types natively. pi's own
 * engines field requires it (>=22.19.0), so a host that IS node already
 * satisfies it; only a node found on PATH needs checking. */
const MIN_NODE = [22, 19, 0] as const;

/** The floor as a string, so the diagnostics cannot drift from the
 * constant they describe. */
const MIN_NODE_LABEL = MIN_NODE.join(".");

/** Seams for the facts the runtime choice depends on: the host's own
 * executable, the PATH lookup, and the version probe. All three are
 * injected only by the tests, which need the branches a live host never
 * takes (nothing on PATH, a too-old node on PATH). */
export interface RunnerRuntimeOptions {
	/** The host executable. Defaults to process.execPath. */
	execPath?: string;
	/** PATH lookup for one binary name. Defaults to resolveExecutable. */
	resolve?: (name: string) => string | null;
	/** The version a candidate reports, or null when it cannot be
	 * determined. Defaults to running `<candidate> --version`. */
	version?: (candidate: string) => string | null;
	/** An already-resolved runtime. Skips both lookups. The dispatch path
	 * resolves the runtime before it writes any files, then passes the
	 * result in, so the refusal happens before the first side effect. */
	runtime?: string | null;
}

/** How the runtime was resolved: a usable runtime, or the reason there is
 * none. The refusal is a value, not an exception — the dispatch path
 * reports it like any other refusal instead of crashing. */
export type RuntimeResolution =
	| { ok: true; runtime: string }
	| { ok: false; reason: string };

/** The invocation for the dispatched subagent child, or the refusal that
 * replaces it. */
export type RunnerInvocation =
	| { ok: true; command: string; args: string[] }
	| { ok: false; reason: string };

/** Compare a reported version against MIN_NODE. An unparseable version is
 * rejected: accepting it would restore the late, opaque failure this check
 * exists to prevent. */
function satisfiesMinNode(reported: string): boolean {
	const parts = reported.trim().replace(/^v/, "").split(".");
	const nums: number[] = [];
	for (const part of parts) {
		const n = Number.parseInt(part, 10);
		if (!Number.isFinite(n)) return false;
		nums.push(n);
	}
	for (let i = 0; i < MIN_NODE.length; i++) {
		const got = nums[i] ?? 0;
		if (got > MIN_NODE[i]) return true;
		if (got < MIN_NODE[i]) return false;
	}
	return true;
}

/** Ask a candidate for its version. A candidate that cannot report one is
 * treated as unusable: the version floor cannot be confirmed, so it is not
 * used. */
function probeVersion(candidate: string): string | null {
	try {
		const reported = execFileSync(candidate, ["--version"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		// A candidate that exits 0 with no output has not reported a
		// version. Treat it as unknown rather than as the empty string,
		// which would render as "it is version ." in the refusal.
		return reported === "" ? null : reported;
	} catch {
		return null;
	}
}

/** The runtime that executes runner.ts, or the reason there is none.
 *
 * The host's own execPath is used whenever it is a JS runtime — node (pi's
 * engines require >=22.19, which strips erasable TypeScript natively;
 * verified on v24) or bun (runs TS natively). The host is trusted without a
 * version probe: pi itself is TypeScript and runs on that runtime, so it
 * already satisfies the floor.
 *
 * A host whose execPath is neither (a compiled pi binary) cannot execute
 * TypeScript, so a node/bun on PATH is the only alternative. node is tried
 * first to keep the runtime the same one the host would have used before,
 * and its version is checked: a node older than 22.19 cannot strip types,
 * so it would die inside runner.ts with the same far-from-cause error this
 * whole check exists to prevent. bun is tried second and needs no version
 * check — it strips types natively at any version — so it rescues a host
 * whose only node is too old.
 *
 * A refusal is a real answer, not a fallback: resolveExecutable searches a
 * superset of what spawn would search (the known bin directories as well as
 * PATH), so when it finds nothing, a bare "node" would fail to spawn with an
 * opaque ENOENT. The caller refuses the dispatch instead. */
export function resolveRunnerRuntime(options: RunnerRuntimeOptions = {}): RuntimeResolution {
	// An already-resolved runtime wins, including an explicit null: the
	// dispatch resolves once and passes the answer in, so the answer must
	// not be re-derived — and must not fall through to a PATH lookup that
	// could find a different runtime.
	if (options.runtime !== undefined) {
		if (options.runtime === null || options.runtime === "") {
			return { ok: false, reason: missingRuntimeReason(options.execPath) };
		}
		return { ok: true, runtime: options.runtime };
	}
	const execPath = options.execPath ?? process.execPath;
	const execName = path.basename(execPath).toLowerCase();
	if (JS_RUNTIME.test(execName)) return { ok: true, runtime: execPath };
	const resolve = options.resolve ?? ((name: string) => resolveExecutable({ names: [name] }));
	const version = options.version ?? probeVersion;
	const node = resolve("node");
	if (node !== null) {
		const found = version(node);
		if (found !== null && satisfiesMinNode(found)) return { ok: true, runtime: node };
		const bun = resolve("bun");
		if (bun !== null) return { ok: true, runtime: bun };
		return { ok: false, reason: outdatedNodeReason(node, found) };
	}
	const bun = resolve("bun");
	if (bun !== null) return { ok: true, runtime: bun };
	return { ok: false, reason: missingRuntimeReason(execPath) };
}

/** Why no runtime could be found, in the words the dispatch reports. The
 * message names the missing binaries, says how to get one, and names the
 * foreground path — a foreground subagent does not run the runner script,
 * so it does not need a JS runtime on PATH. The host executable is named
 * rather than described: the branch is taken by any non-node/bun execPath,
 * and telling the user their host is "a compiled binary" would be wrong
 * when it is something else. */
export function missingRuntimeReason(execPath?: string): string {
	const host = execPath ?? process.execPath;
	return [
		"No JavaScript runtime found.",
		"A background subagent runs the runner script under node or bun, but this host (" + host + ") is neither, and no node or bun was found on PATH.",
		"Install Node.js (>=" + MIN_NODE_LABEL + ") or Bun and ensure `node` or `bun` is on PATH, then re-dispatch.",
		"A foreground subagent (no background:true) does not use the runner script.",
	].join(" ");
}

/** Why the node on PATH is not usable, in the words the dispatch reports. */
export function outdatedNodeReason(nodePath: string, reported: string | null): string {
	const what = reported === null ? "its version could not be determined" : `it is version ${reported}`;
	return [
		"JavaScript runtime too old.",
		`${nodePath} was found on PATH but ${what}; the runner script needs Node.js >=${MIN_NODE_LABEL} for native TypeScript stripping.`,
		"Upgrade Node.js, or install Bun and ensure `bun` is on PATH, then re-dispatch.",
	].join(" ");
}

/** Invocation for the dispatched subagent child: the runner script plus
 * the identical argv the `pi --mode json -p` child received. The caller
 * passes that argv through unchanged; buildPueueShellCommand then wraps
 * command+args in the script(1) PTY exactly as before. */
export function getRunnerInvocation(args: string[], options: RunnerRuntimeOptions = {}): RunnerInvocation {
	const resolution = resolveRunnerRuntime(options);
	if (!resolution.ok) return { ok: false, reason: resolution.reason };
	return { ok: true, command: resolution.runtime, args: [runnerScriptPath(), ...args] };
}
