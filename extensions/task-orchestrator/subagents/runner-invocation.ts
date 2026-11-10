// runner-invocation.ts — parent-side resolution of the runner child process.
//
// Seam: callers learn getRunnerInvocation(args) → { command, args } — the
// runner script followed by the SAME argv the `pi --mode json -p` child
// received, under a JS runtime that can execute it. Everything else — where
// runner.ts lives on disk, which runtime is picked — stays inside.
//
// Why a sibling module: this is pure node:path/fs resolution with no SDK
// touch, so it stays outside the ADR-0001 seam count and is unit-testable
// without loading the dispatch graph. subagent.ts stays the only importer.
//
// #101 seam: the off-by-default feature flag lands at the single call site
// in subagent.ts (runSingleAgentBackground), which chooses between this
// invocation and getPiInvocation — not here.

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

/** The runtime that executes runner.ts. The host's own execPath is used
 * whenever it is a JS runtime — node (pi's engines require >=22.19, which
 * strips erasable TypeScript natively; verified on v24) or bun (runs TS
 * natively). A compiled pi binary as execPath cannot execute TypeScript,
 * so fall back to a node/bun on PATH through the same resolveExecutable
 * seam the pueue adapter uses; "node" is the last resort so a missing
 * runtime fails visibly in the task log rather than at dispatch. */
function runnerRuntime(): string {
	const execName = path.basename(process.execPath).toLowerCase();
	if (JS_RUNTIME.test(execName)) return process.execPath;
	return resolveExecutable({ names: ["node", "bun"] }) ?? "node";
}

/** Invocation for the dispatched subagent child: the runner script plus
 * the identical argv the `pi --mode json -p` child received. The caller
 * passes that argv through unchanged; buildPueueShellCommand then wraps
 * command+args in the script(1) PTY exactly as before. */
export function getRunnerInvocation(args: string[]): { command: string; args: string[] } {
	return { command: runnerRuntime(), args: [runnerScriptPath(), ...args] };
}
