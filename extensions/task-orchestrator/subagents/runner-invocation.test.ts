import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getRunnerInvocation, missingRuntimeReason, resolveRunnerRuntime, runnerScriptPath } from "./runner-invocation.ts";
import { buildPueueShellCommand } from "./subagent.ts";

// #105: the dispatched subagent child is the runner, not `pi --mode json -p`.
// These tests pin the dispatch-side contract: the child receives the exact
// argv the CLI child got, behind the runner's absolute script path, inside
// the unchanged script(1) PTY wrapper — and nothing else in the extension
// (shell tasks included) can resolve to the runner.

const EXT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("runnerScriptPath", () => {
	test("resolves to an absolute runner.ts next to this module that exists on disk", () => {
		const p = runnerScriptPath();
		expect(path.isAbsolute(p)).toBe(true);
		expect(p.endsWith(path.join("subagents", "runner.ts"))).toBe(true);
		expect(fs.existsSync(p)).toBe(true);
	});

	test("does not depend on the host argv[1] or the current working directory", () => {
		// Derived from this module's own URL: a host /reload or a chdir in
		// the dispatch caller must not move it.
		const before = runnerScriptPath();
		const cwd = process.cwd();
		process.chdir("/");
		try {
			expect(runnerScriptPath()).toBe(before);
		} finally {
			process.chdir(cwd);
		}
	});
});

describe("getRunnerInvocation", () => {
	// The exact argv runSingleAgentBackground builds for the child today.
	const dispatchArgv = [
		"--mode", "json", "-p", "--no-session",
		"--model", "anthropic/claude-sonnet-4-5",
		"--thinking", "low",
		"--tools", "read,bash",
		"--append-system-prompt", "/tmp/prompts-bg-x/prompt-worker-1.md",
		"Task: do the thing",
	];

	test("preserves the pi-child argv exactly after the script slot", () => {
		const inv = getRunnerInvocation(dispatchArgv);
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		expect(inv.args.slice(1)).toEqual(dispatchArgv);
	});

	test("argv[0] is the runner's absolute path", () => {
		const inv = getRunnerInvocation(dispatchArgv);
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		expect(inv.args[0]).toBe(runnerScriptPath());
	});

	test("command is a JS runtime that can execute the runner", () => {
		const inv = getRunnerInvocation(dispatchArgv);
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		const base = path.basename(inv.command).toLowerCase();
		// node (type-stripping) or bun run runner.ts directly; a resolved
		// absolute path is also acceptable. What is NOT acceptable is the
		// `pi` CLI — it cannot execute the runner script.
		expect(base).not.toBe("pi");
		expect(/^(node|bun)(\.exe)?$/.test(base) || fs.existsSync(inv.command)).toBe(true);
	});
});

// #115: the bare "node" fallback was undeclared and unchecked. A host with
// no JS runtime on PATH used to fail with an opaque spawn ENOENT, late and
// far from the cause. The dispatch now refuses, and says why.
//
// The version floor matters too: node only strips TypeScript types natively
// from 22.19, so an older node on PATH would fail inside runner.ts with the
// same far-from-cause error.
describe("the no-runtime refusal (#115)", () => {
	const dispatchArgv = ["--mode", "json", "-p", "--no-session", "Task: hello"];

	// A resolver that finds nothing on PATH.
	const nothingOnPath = () => null;

	test("a compiled pi host with no node/bun on PATH refuses instead of falling back to node", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: nothingOnPath,
		});
		expect(resolution.ok).toBe(false);
		if (resolution.ok) return;
		expect(resolution.reason).toContain("No JavaScript runtime found");
	});

	test("the refusal names the missing runtimes and the way to fix it", () => {
		const reason = missingRuntimeReason("/opt/pi/bin/pi");
		expect(reason).toContain("node");
		expect(reason).toContain("bun");
		expect(reason).toContain("PATH");
		expect(reason).toContain("Node.js");
		// The host is NAMED, not described: the branch is taken by any
		// non-node/bun execPath, and "a compiled binary" would be a lie
		// for a host launched as `nodejs`.
		expect(reason).toContain("/opt/pi/bin/pi");
	});

	test("getRunnerInvocation returns the refusal, not a bare 'node' command", () => {
		const inv = getRunnerInvocation(dispatchArgv, {
			execPath: "/opt/pi/bin/pi",
			resolve: nothingOnPath,
		});
		expect(inv.ok).toBe(false);
		if (inv.ok) return;
		expect(inv.reason).toContain("No JavaScript runtime found");
		// The old shape: a command of "node" that would fail to spawn.
		expect("command" in inv).toBe(false);
	});

	test("a host that IS node or bun uses its own execPath and never refuses", () => {
		// path.basename is platform-aware, so the Windows spellings are
		// only meaningful on Windows.
		const hosts = process.platform === "win32"
			? ["C:\\node.exe", "C:\\bun.exe"]
			: ["/usr/bin/node", "/usr/local/bin/bun"];
		for (const execPath of hosts) {
			const resolution = resolveRunnerRuntime({ execPath });
			expect(resolution.ok).toBe(true);
			if (!resolution.ok) continue;
			expect(resolution.runtime).toBe(execPath);
		}
	});

	test("the host fast path does not consult PATH at all", () => {
		// Without this, a regression that resolved from PATH first would
		// still pass whenever PATH happens to hold the same binary.
		let lookedUp = false;
		const resolution = resolveRunnerRuntime({
			execPath: "/usr/bin/node",
			resolve: () => {
				lookedUp = true;
				return null;
			},
		});
		expect(resolution.ok).toBe(true);
		expect(lookedUp).toBe(false);
	});

	test("a compiled host with a new-enough node on PATH uses it", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
			version: () => "v24.18.1",
		});
		expect(resolution.ok).toBe(true);
		if (!resolution.ok) return;
		expect(resolution.runtime).toBe("/usr/local/bin/node");
	});

	test("a node too old to strip types is refused, not used", () => {
		// node 18 cannot run runner.ts at all: it dies with
		// ERR_UNKNOWN_FILE_EXTENSION. Using it would reproduce the exact
		// far-from-cause failure this whole check exists to prevent.
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/bin/node" : null),
			version: () => "v18.19.1",
		});
		expect(resolution.ok).toBe(false);
		if (resolution.ok) return;
		expect(resolution.reason).toContain("too old");
		expect(resolution.reason).toContain("22.19");
	});

	test("bun rescues a host whose only node is too old", () => {
		// bun strips TypeScript natively at any version, so it is the
		// fallback when node cannot be trusted.
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/bin/node" : "/usr/local/bin/bun"),
			version: () => "v18.19.1",
		});
		expect(resolution.ok).toBe(true);
		if (!resolution.ok) return;
		expect(resolution.runtime).toBe("/usr/local/bin/bun");
	});

	test("bun alone is used without any version probe", () => {
		let probed = false;
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "bun" ? "/usr/local/bin/bun" : null),
			version: () => {
				probed = true;
				return "v0.0.0";
			},
		});
		expect(resolution.ok).toBe(true);
		if (!resolution.ok) return;
		expect(resolution.runtime).toBe("/usr/local/bin/bun");
		expect(probed).toBe(false);
	});

	test("a node that cannot report a version is not trusted", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/bin/node" : null),
			version: () => null,
		});
		expect(resolution.ok).toBe(false);
	});

	test("an already-resolved runtime is used without either lookup", () => {
		let lookedUp = false;
		const resolution = resolveRunnerRuntime({
			runtime: "/usr/bin/bun",
			execPath: "/opt/pi/bin/pi",
			resolve: () => {
				lookedUp = true;
				return null;
			},
		});
		expect(resolution.ok).toBe(true);
		if (!resolution.ok) return;
		expect(resolution.runtime).toBe("/usr/bin/bun");
		expect(lookedUp).toBe(false);
	});

	test("an already-resolved null is a refusal, not a fallback to PATH", () => {
		// resolveRunnerRuntime distinguishes undefined (look up) from
		// null (there is none). A truthiness guard would let null fall
		// through to a real PATH lookup, which on a dev box finds a node
		// and turns the refusal into a silent success.
		let lookedUp = false;
		const resolution = resolveRunnerRuntime({
			runtime: null,
			execPath: "/opt/pi/bin/pi",
			resolve: () => {
				lookedUp = true;
				return "/usr/local/bin/node";
			},
		});
		expect(resolution.ok).toBe(false);
		expect(lookedUp).toBe(false);
	});

	test("an empty resolved runtime is a refusal too", () => {
		// `""` is allowed by the string type and easy to pass through a
		// seam. It would become { ok: true, command: "" } — a spawn that
		// fails late, which is what this whole change removes.
		const resolution = resolveRunnerRuntime({ runtime: "" });
		expect(resolution.ok).toBe(false);
	});

	test("getRunnerInvocation honours an already-resolved runtime", () => {
		// The dispatch's actual call shape. A regression that ignored
		// options here would do a second PATH lookup and refuse on a
		// compiled host that already had a resolved runtime.
		const inv = getRunnerInvocation(dispatchArgv, {
			runtime: "/usr/bin/bun",
			resolve: nothingOnPath,
		});
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		expect(inv.command).toBe("/usr/bin/bun");
	});

	test("getRunnerInvocation refuses an already-resolved null", () => {
		const inv = getRunnerInvocation(dispatchArgv, { runtime: null });
		expect(inv.ok).toBe(false);
	});

	// The floor is the crux of the whole check, so the boundary is pinned
	// exactly: one below it, exactly on it, and one above it. A version
	// far from the threshold would not catch an off-by-one.
	const floor = "22.19.0";
	const below = "22.18.9";
	const above = "23.0.0";

	test("a node exactly on the floor is accepted", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
			version: () => `v${floor}`,
		});
		expect(resolution.ok).toBe(true);
	});

	test("a node one patch below the floor is refused", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
			version: () => `v${below}`,
		});
		expect(resolution.ok).toBe(false);
	});

	test("a node on the next major is accepted", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
			version: () => `v${above}`,
		});
		expect(resolution.ok).toBe(true);
	});

	test("a version that does not parse is refused, not accepted", () => {
		// Accepting an unparseable version would restore the late,
		// opaque failure the check exists to prevent.
		for (const reported of ["garbage", "", "v", "v22", "v22.x.0", "v22.19.x-beta"]) {
			const resolution = resolveRunnerRuntime({
				execPath: "/opt/pi/bin/pi",
				resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
				version: () => reported,
			});
			expect(resolution.ok).toBe(false);
		}
	});

	test("a pre-release suffix on a supported version is accepted", () => {
		// node reports "v24.18.1-pre" on some builds; the trailing token
		// must not turn a supported version into a refusal.
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/local/bin/node" : null),
			version: () => "v24.18.1-pre",
		});
		expect(resolution.ok).toBe(true);
	});

	test("the refusal message names the floor it enforced", () => {
		const resolution = resolveRunnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: (name) => (name === "node" ? "/usr/bin/node" : null),
			version: () => "v18.19.1",
		});
		expect(resolution.ok).toBe(false);
		if (resolution.ok) return;
		expect(resolution.reason).toContain("22.19");
	});
});

describe("the pueue shell command", () => {
	test("keeps the script(1) PTY wrapper around the runner invocation", () => {
		const inv = getRunnerInvocation(["--mode", "json", "-p", "--no-session", "hi"]);
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		const shell = buildPueueShellCommand(inv.command, inv.args);
		expect(shell.startsWith("script -q -c ")).toBe(true);
		expect(shell).toContain("runner.ts");
	});

	test("gives the child EOF on stdin so a blocked read cannot hang forever", () => {
		// Pueue hands a task an open stdin pipe that never reaches EOF. A
		// subagent that reaches an approval gate would wait for a reply that
		// can never arrive (forensics: pueue:158/159 hung 2h47m at 0% CPU).
		// The redirection must be on `script`, so the child's stdin is
		// /dev/null while its stdout stays the PTY the log reader needs.
		const inv = getRunnerInvocation(["--mode", "json", "-p", "--no-session", "hi"]);
		expect(inv.ok).toBe(true);
		if (!inv.ok) return;
		const shell = buildPueueShellCommand(inv.command, inv.args);
		expect(shell.endsWith(" < /dev/null")).toBe(true);
	});
});

describe("shell tasks never resolve to the runner", () => {
	test("runner-invocation is imported only by the subagent dispatch", () => {
		// bg_task's shell path runs the user's own command verbatim; the
		// runner resolver must stay reachable from the subagent dispatch
		// alone, so no other module can accidentally spawn it.
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const p = path.join(dir, e.name);
				// Dot-directories hold checkouts, not source: .worktrees/ nests
				// whole worktrees of this repo, and a scan that walks into one
				// counts the same file once per checkout.
				if (e.isDirectory()) {
					if (!e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "docs") walk(p);
					continue;
				}
				if (!e.name.endsWith(".ts") || e.name.endsWith(".test.ts")) continue;
				const src = fs.readFileSync(p, "utf8");
				if (/from\s+["'][^"']*runner-invocation\.ts["']/.test(src)) {
					offenders.push(path.relative(EXT_ROOT, p));
				}
			}
		};
		walk(EXT_ROOT);
		expect(offenders).toEqual([path.join("task-orchestrator", "subagents", "subagent.ts")]);
	});
});
