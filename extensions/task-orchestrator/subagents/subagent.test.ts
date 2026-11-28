import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childToolSelection, DISPATCH_GUIDANCE, discoverAgents, getResultOutput, isFailedResult, resolveCallMode, resolveExecutionMode, resolveInboxTargetId, type SingleResult, type UsageStats } from "./subagent.ts";
import { getRunnerInvocation } from "./runner-invocation.ts";
import { encode } from "../model/task-label.ts";
import type { PueueTask } from "../model/task-state.ts";

// SCOPE — read this before trusting a coverage number.
//
// These tests pin the *classification contract* that the foreground abort path
// depends on. They do NOT exercise runSingleAgent: that spawns a real `pi`
// process and needs an AbortSignal that actually fires, and this repo has no
// mocking framework and no injectable spawn. Disabling the abort stamp in
// subagent.ts leaves every test here passing — verified, not assumed.
//
// So the stamp itself is guarded by reading, not by a test. What these tests
// do guard is that isFailedResult keeps treating an aborted result as a
// failure, which is the assumption the stamp relies on. If that predicate ever
// changes, this file is where it should fail first.

const USAGE: UsageStats = {
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
	cost: 0, contextTokens: 0, turns: 0,
};

/** A minimal well-formed result; the fields under test are exitCode and stopReason. */
const result = (over: Partial<SingleResult>): SingleResult => ({
	agent: "scout",
	agentSource: "user",
	task: "t",
	exitCode: 0,
	messages: [],
	stderr: "",
	usage: USAGE,
	...over,
});

describe("subagent result classification", () => {
  test("an aborted result is a failure, not a success", () => {
    // The contract the abort stamp depends on.
    expect(isFailedResult(result({ exitCode: 1, stopReason: "aborted" }))).toBe(true);
  });

  test("the un-stamped abort shape reads as success — this is why the stamp exists", () => {
    // A SIGTERM'd process closes with a null code, so `resolve(code ?? 0)`
    // yields exitCode 0, and a process killed mid-stream never emits a
    // stopReason. Un-stamped, the abort is indistinguishable from success.
    expect(isFailedResult(result({}))).toBe(false);
  });

  test("a clean run is not a failure", () => {
    expect(isFailedResult(result({}))).toBe(false);
  });

  test("a failed result yields a readable message rather than throwing", () => {
    // getResultOutput is the fallback chain execute() uses to build the text
    // the model sees. On the abort path it now runs where it previously never
    // did, so it must be known not to throw on a bodiless result.
    const aborted = result({ exitCode: 1, stopReason: "aborted" });
    expect(() => getResultOutput(aborted)).not.toThrow();
    expect(getResultOutput(aborted)).toBe("(no output)");
  });

  test("an aborted result carrying stderr reports that stderr", () => {
    expect(
      getResultOutput(result({ exitCode: 1, stopReason: "aborted", stderr: "terminated" })),
    ).toBe("terminated");
  });
});

describe("resolveExecutionMode", () => {
	test("explicit background flag beats the agent default in both directions", () => {
		// background:true forces a blocking scout into the background…
		expect(resolveExecutionMode({ blocking: true }, true)).toBe("background");
		// …and background:false forces a non-blocking worker into the foreground.
		expect(resolveExecutionMode({ blocking: false }, false)).toBe("foreground");
		expect(resolveExecutionMode({}, false)).toBe("foreground");
	});

	test("without an explicit flag the agent default decides", () => {
		expect(resolveExecutionMode({ blocking: true }, undefined)).toBe("foreground");
		expect(resolveExecutionMode({ blocking: false }, undefined)).toBe("background");
		expect(resolveExecutionMode({}, undefined)).toBe("background");
	});

	test("matching inline blocking is authoritative when defined (C2 Q1a)", () => {
		// The precedence chain lives exactly once, here: explicit flag,
		// then inline match, then the agent's own flag. The call card
		// (resolveCallMode) gathers these inputs; it never re-derives.
		expect(resolveExecutionMode({ blocking: true }, undefined, false)).toBe("background");
		expect(resolveExecutionMode({ blocking: false }, undefined, true)).toBe("foreground");
		expect(resolveExecutionMode({ blocking: true }, undefined, undefined)).toBe("foreground");
		// Explicit flag still beats an inline match in both directions.
		expect(resolveExecutionMode({ blocking: false }, true, true)).toBe("background");
		expect(resolveExecutionMode({ blocking: true }, false, false)).toBe("foreground");
	});

	test("omitted background survives the host arg pipeline (no schema default fill)", async () => {
		// The host validates args with Value.Convert (never fills defaults)
		// before execute() reads them; the execute branch re-derives
		// undefined via a typeof-boolean guard. If the schema ever regains
		// `default: true`, Convert still leaves it absent — but Value.Default
		// would fill it, so pin the schema against the fill here.
		const { Value } = await import("typebox/value");
		const { SubagentParams } = await import("./subagent.ts");
		const defaulted = Value.Default(SubagentParams, { agent: "scout", task: "t" }) as Record<string, unknown>;
		expect("background" in defaulted).toBe(false);
	});
});

describe("builtin blocking defaults", () => {
	test("read-only agents resolve inline; worker-type agents resolve background", () => {
		// Isolated cwd: the real user agent dir may carry a `scout.md`
		// override that flips `blocking`, so `user` scope here would be
		// environment-dependent. `project` scope in an empty temp dir
		// resolves builtins only (no .pi/agents up-tree from mkdtemp).
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-builtin-"));
		try {
			const { agents } = discoverAgents(dir, "project");
		const mode = (name: string) => {
			const agent = agents.find((a) => a.name === name);
			expect(agent).toBeDefined();
			return resolveExecutionMode(agent!, undefined);
		};
		expect(mode("scout")).toBe("foreground");
		expect(mode("explore")).toBe("foreground");
		expect(mode("planner")).toBe("foreground");
		expect(mode("worker")).toBe("background");
		expect(mode("general-purpose")).toBe("background");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("markdown agent blocking frontmatter", () => {
	test("strict booleans map through; other types are ignored, not coerced", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-"));
		// "project" scope resolves <cwd>/.pi/agents via findNearestProjectAgentsDir.
		const agentsDir = path.join(dir, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		try {
			for (const [file, fm] of [["on.md", "blocking: true"], ["off.md", "blocking: false"], ["str.md", 'blocking: "true"'], ["num.md", "blocking: 1"]] as const) {
				fs.writeFileSync(path.join(agentsDir, file), `---\nname: ${file.replace(".md", "")}\ndescription: d\n${fm}\n---\nbody`);
			}
			const { agents } = discoverAgents(dir, "project");
			const blocking = (name: string) => agents.find((a) => a.name === name)?.blocking;
			expect(blocking("on")).toBe(true);
			expect(blocking("off")).toBe(false);
			// Quoted "true" and 1 are YAML strings/numbers, not booleans —
			// ignored rather than coerced, so a typo never flips execution mode.
			expect(blocking("str")).toBeUndefined();
			expect(blocking("num")).toBeUndefined();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveCallMode (call-card display)", () => {
	// Display-only: the card mirrors the rule execute() applies via
	// resolveExecutionMode — explicit per-call `background` wins, else
	// the agent's `blocking` flag (blocking → inline). These pin the
	// mirror so a future dispatch-rule change fails here first.
	test("explicit background flag wins in both directions", () => {
		expect(resolveCallMode("scout", { background: true }, "user", undefined)).toBe("background");
		expect(resolveCallMode("worker", { background: false }, "user", undefined)).toBe("inline");
	});

	test("without a flag, builtin blocking agents read inline and workers read background", () => {
		// Same isolation as the builtin-blocking test above: `user`
		// scope reads the real ~/.pi/agent/agents dir, where a local
		// `scout.md` would flip these. `project` in an empty temp dir
		// resolves builtins only.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-card-"));
		try {
			expect(resolveCallMode("scout", {}, "project", dir)).toBe("inline");
			expect(resolveCallMode("explore", {}, "project", dir)).toBe("inline");
			expect(resolveCallMode("planner", {}, "project", dir)).toBe("inline");
			expect(resolveCallMode("worker", {}, "project", dir)).toBe("background");
			expect(resolveCallMode("general-purpose", {}, "project", dir)).toBe("background");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a matching inline definition without blocking defaults to background", () => {
		// Regression: the card fell through to filesystem discovery when
		// inline `blocking` was omitted, so an inline agent named
		// `scout` rendered [inline] while execute() ran it background.
		// The matching inline config is authoritative (missing flag =
		// background, same as execute()).
		expect(resolveCallMode("scout", { agentInline: { name: "scout" } }, "project", undefined)).toBe("background");
		expect(resolveCallMode("ephem", { agentInline: { name: "ephem" } }, "project", undefined)).toBe("background");
	});

	test("an ephemeral inline definition decides by its own blocking flag", () => {
		expect(resolveCallMode("ephem", { agentInline: { name: "ephem", blocking: true } }, "user", undefined)).toBe("inline");
		expect(resolveCallMode("ephem", { agentInline: { name: "ephem", blocking: false } }, "user", undefined)).toBe("background");
	});

	test("unknown names resolve background, matching the dispatch default", () => {
		expect(resolveCallMode("no-such-agent", {}, "user", undefined)).toBe("background");
		expect(resolveCallMode("...", {}, "user", undefined)).toBe("background");
	});

	test("a project-local override flips the card the same way it flips dispatch", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-mode-"));
		const agentsDir = path.join(dir, ".pi", "agents");
		fs.mkdirSync(agentsDir, { recursive: true });
		try {
			// Project redefines scout as non-blocking: both the card and
			// execute() must agree on background (execute() reads the
			// same discoverAgents result the card lookup reads).
			fs.writeFileSync(path.join(agentsDir, "scout.md"), "---\nname: scout\ndescription: d\nblocking: false\n---\nbody");
			expect(resolveCallMode("scout", { agent: "scout" }, "both", dir)).toBe("background");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("DISPATCH_GUIDANCE (ticket #6 docs block)", () => {
	test("carries the when-to-use-after paragraph, the aggregate recipe, and solutionSpace guidance", () => {
		// The three acceptance items from #6, pinned by keyword so the
		// prose can be trimmed but the coverage cannot silently drop.
		expect(DISPATCH_GUIDANCE).toContain("after:");
		expect(DISPATCH_GUIDANCE).toContain("Plain parallel work needs no after:");
		expect(DISPATCH_GUIDANCE).toContain("Fan-in aggregate recipe");
		expect(DISPATCH_GUIDANCE).toContain("solutionSpace");
		expect(DISPATCH_GUIDANCE).toContain("Volume of work does not widen it");
	});

	test("wording matches shipped #4/#5 behavior (no stale promises)", () => {
		// #5: agent:// is a registry-free addressing alias — never a join token.
		expect(DISPATCH_GUIDANCE).toContain("agent:// resolves to one, never a join token");
		// #4: ordering is after-gating, not a mode flag; failures surface
		// as daemon FailedDependency with zero LLM turns.
		expect(DISPATCH_GUIDANCE).toContain("daemon FailedDependency, zero LLM turns");
	});
});

describe("foreground guard wording (stays in subagent.test.ts)", () => {
	// The rejectedForegroundOptions unit cases moved to
	// task-dispatch.test.ts with the function (C1 Q1a); what stays here
	// is the wording pin on DISPATCH_GUIDANCE, which subagent.ts owns.
	test("DISPATCH_GUIDANCE states the foreground rule", () => {
		expect(DISPATCH_GUIDANCE).toContain("foreground");
	});
});

describe("background subagent invocation (always runner)", () => {
	test("the dispatched child is the runner with the SAME argv the plain CLI received", () => {
		// #105: the control channel is always on — no settings.json flag.
		// Every background subagent runs through runner.ts so its control
		// inbox is live and action=steer / action=followup can reach it.
		const args = ["--mode", "json", "-p", "--no-session", "Task: hello"];
		const on = getRunnerInvocation(args);
		expect(on.ok).toBe(true);
		if (!on.ok) return;
		expect(on.args[0]).toEndWith("runner.ts");
		expect(on.args.slice(1)).toEqual(args);
	});
});

describe("resolveInboxTargetId (control-channel target)", () => {
	const scout = { id: 7, label: encode({ sessionId: "s1", subagentAgent: "scout" }) } as PueueTask;
	const other = { id: 9, label: encode({ sessionId: "s1", subagentAgent: "explore" }) } as PueueTask;
	const tasks = [scout, other];

	test("a bare numeric id resolves to that task", () => {
		expect(resolveInboxTargetId("7", tasks)).toBe(7);
		expect(resolveInboxTargetId("pueue:7", tasks)).toBe(7);
		expect(resolveInboxTargetId("  pueue:9 ", tasks)).toBe(9);
	});

	test("an agent-name stem resolves when it is unambiguous", () => {
		expect(resolveInboxTargetId("scout", tasks)).toBe(7);
		expect(resolveInboxTargetId("pueue:scout", tasks)).toBe(7);
	});

	test("an unknown id resolves to null so the caller reports the miss", () => {
		expect(resolveInboxTargetId("pueue:404", tasks)).toBeNull();
		expect(resolveInboxTargetId("nosuchagent", tasks)).toBeNull();
		expect(resolveInboxTargetId("", tasks)).toBeNull();
	});

	test("a numeric id that matches no task does NOT fall through to a name", () => {
		// A wrong pueue id must report "unknown task", not silently steer
		// some other subagent whose name happens to look numeric.
		expect(resolveInboxTargetId("pueue:404", tasks)).toBeNull();
	});
});

describe("childToolSelection (a child keeps the peer tool)", () => {
	test("a declared tool list gains peer so the child can message back", () => {
		expect(childToolSelection(["read", "grep", "find", "ls", "bash"])).toEqual([
			"read", "grep", "find", "ls", "bash", "peer",
		]);
	});

	test("an already-listed peer is not duplicated", () => {
		expect(childToolSelection(["read", "peer"])).toEqual(["read", "peer"]);
	});

	test("no declared list means no --tools flag and the default selection", () => {
		expect(childToolSelection(undefined)).toBeUndefined();
		expect(childToolSelection([])).toBeUndefined();
	});
});
