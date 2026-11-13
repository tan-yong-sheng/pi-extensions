import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getRunnerInvocation, missingRuntimeReason, runnerRuntime, runnerScriptPath } from "./runner-invocation.ts";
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
describe("the no-runtime refusal (#115)", () => {
	const dispatchArgv = ["--mode", "json", "-p", "--no-session", "Task: hello"];

	test("a compiled pi host with no node/bun on PATH refuses instead of falling back to node", () => {
		const runtime = runnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: () => null,
		});
		expect(runtime).toBeNull();
	});

	test("the refusal names the missing runtimes and the way to fix it", () => {
		const reason = missingRuntimeReason();
		expect(reason).toContain("node");
		expect(reason).toContain("bun");
		expect(reason).toContain("PATH");
		expect(reason).toContain("Node.js");
	});

	test("getRunnerInvocation returns the refusal, not a bare 'node' command", () => {
		const inv = getRunnerInvocation(dispatchArgv, {
			execPath: "/opt/pi/bin/pi",
			resolve: () => null,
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
			const runtime = runnerRuntime({ execPath });
			expect(runtime).toBe(execPath);
		}
	});

	test("a compiled host with node on PATH uses the resolved runtime", () => {
		const runtime = runnerRuntime({
			execPath: "/opt/pi/bin/pi",
			resolve: () => "/usr/local/bin/node",
		});
		expect(runtime).toBe("/usr/local/bin/node");
	});

	test("an already-resolved runtime is used without either lookup", () => {
		let lookedUp = false;
		const runtime = runnerRuntime({
			runtime: "/usr/bin/bun",
			execPath: "/opt/pi/bin/pi",
			resolve: () => {
				lookedUp = true;
				return null;
			},
		});
		expect(runtime).toBe("/usr/bin/bun");
		expect(lookedUp).toBe(false);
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
				if (e.isDirectory()) {
					if (e.name !== "node_modules" && e.name !== "docs") walk(p);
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
