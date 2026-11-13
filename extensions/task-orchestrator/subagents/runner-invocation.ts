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

/** Seams for the two facts the runtime choice depends on: the host's own
 * executable and the PATH lookup. Both are injected only by the tests, which
 * need the no-runtime branch that a live host never takes. */
export interface RunnerRuntimeOptions {
	/** The host executable. Defaults to process.execPath. */
	execPath?: string;
	/** The node/bun lookup. Defaults to resolveExecutable over both names. */
	resolve?: () => string | null;
	/** An already-resolved runtime. Skips both lookups. The dispatch path
	 * resolves the runtime before it writes any files, then passes the
	 * result in, so the refusal happens before the first side effect. */
	runtime?: string | null;
}

/** The runtime that executes runner.ts, or null when none can be found.
 *
 * The host's own execPath is used whenever it is a JS runtime — node (pi's
 * engines require >=22.19, which strips erasable TypeScript natively;
 * verified on v24) or bun (runs TS natively). A compiled pi binary as
 * execPath cannot execute TypeScript, so a node/bun on PATH is the only
 * alternative, found through the same resolveExecutable seam the pueue
 * adapter uses.
 *
 * null is a real answer, not a fallback: resolveExecutable searches a
 * superset of what spawn would search (the known bin directories as well as
 * PATH), so when it finds nothing, a bare "node" would fail to spawn with an
 * opaque ENOENT. The caller refuses the dispatch instead. */
export function runnerRuntime(options: RunnerRuntimeOptions = {}): string | null {
	if (options.runtime !== undefined) return options.runtime;
	const execPath = options.execPath ?? process.execPath;
	const execName = path.basename(execPath).toLowerCase();
	if (JS_RUNTIME.test(execName)) return execPath;
	const resolve = options.resolve ?? (() => resolveExecutable({ names: ["node", "bun"] }));
	return resolve();
}

/** Why no runtime could be found, in the words the dispatch reports. The
 * message names the missing binaries, says how to get one, and names the
 * foreground path — a foreground subagent does not run the runner script,
 * so it does not need a JS runtime on PATH. */
export function missingRuntimeReason(): string {
	return "No JavaScript runtime found — a background subagent runs the runner script under node or bun, and this pi host is a compiled binary that cannot execute TypeScript. Install Node.js (>=22.19) or Bun and ensure `node` or `bun` is on PATH, then re-dispatch. A foreground subagent (no background:true) does not use the runner script.";
}

/** The invocation for the dispatched subagent child, or the refusal that
 * replaces it. The refusal is a value, not an exception: the dispatch path
 * reports it like any other refusal instead of crashing. */
export type RunnerInvocation =
	| { ok: true; command: string; args: string[] }
	| { ok: false; reason: string };

/** Invocation for the dispatched subagent child: the runner script plus
 * the identical argv the `pi --mode json -p` child received. The caller
 * passes that argv through unchanged; buildPueueShellCommand then wraps
 * command+args in the script(1) PTY exactly as before. */
export function getRunnerInvocation(args: string[], options: RunnerRuntimeOptions = {}): RunnerInvocation {
	const runtime = runnerRuntime(options);
	if (runtime === null) return { ok: false, reason: missingRuntimeReason() };
	return { ok: true, command: runtime, args: [runnerScriptPath(), ...args] };
}
