import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dispatchTask, planDispatch, rejectedForegroundOptions, validateDispatchParams, formatDispatchRejection, composeSilentNote, guardDispatch, resolveWorktreePathSelector, resolveWorktreeSelector, type DispatchRunners } from "./task-dispatch.ts";
import { bgTasksTmpDir, runningHoldersIn, type PueueTask } from "../model/task-state.ts";
import type { NoteDispatchEntry } from "../model/dispatch-entry.ts";

const SID = "test-session";

function runners(over: Partial<DispatchRunners> = {}): DispatchRunners & {
	calls: string[];
	addArgs: string[][];
	queued: number[];
	waiters: number[];
	blobs: number[];
} {
	const calls: string[] = [];
	const addArgs: string[][] = [];
	const queued: number[] = [];
	const waiters: number[] = [];
	const blobs: number[] = [];
	let nextId = 41;
	return {
		calls, addArgs, queued, waiters, blobs,
		pueueAdd: async (args) => {
			addArgs.push(args);
			calls.push("add");
			return { code: 0, stdout: `${nextId++}\n`, stderr: "" };
		},
		pueueStart: async (id) => {
			calls.push(`start:${id}`);
			return { code: 0, stdout: "", stderr: "" };
		},
		groupRun: async (_group, operation) => operation(),
		listSessionTasks: async () => [],
		findDuplicate: () => undefined,
		findHolderConflict: () => undefined,
		syncPolicy: () => { calls.push("sync"); },
		markQueued: (_sid, id) => { queued.push(id); calls.push("markQueued"); },
		noteDispatched: () => { calls.push("dispatched"); },
		noteDispatch: (_sid, id) => { blobs.push(id); calls.push("noteDispatch"); },
		stampCreatedAt: () => { calls.push("stamp"); },
		spawnWaiter: (_sid, id) => { waiters.push(id); calls.push("waiter"); },
		catchUp: () => { calls.push("catchUp"); },
		refreshFooter: () => { calls.push("footer"); },
		...over,
	};
}

const label = {
	sessionId: SID,
	onCompletion: "follow-up" as const,
};

describe("planDispatch", () => {
	test("shell plan: label grammar, add args, no chain", () => {
		const plan = planDispatch(label, { command: "echo hi", groupName: "g", workingDirectory: "/tmp" });
		expect(plan.afterList).toEqual([]);
		expect(plan.chainId).toBeUndefined();
		expect(plan.isTail).toBe(false);
		expect(plan.effectiveOnCompletion).toBe("follow-up");
		expect(plan.label).toContain("completion:follow-up");
		expect(plan.addArgs).toEqual([
			"add", "--print-task-id", "--group", "g", "--working-directory", "/tmp",
			"--label", plan.label, "--", "echo hi",
		]);
		expect(plan.delayExpr).toBeUndefined();
	});

	test("chains++: after + explicit silent, no mint/join (waking link is last follow-up)", () => {
		const middle = planDispatch(
			{ ...label, onCompletion: "silent", after: "pueue:41" },
			{ command: "echo a", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(middle.chainId).toBeUndefined();
		expect(middle.isTail).toBe(false);
		expect(middle.effectiveOnCompletion).toBe("silent");
		expect(middle.label).not.toContain("chainid:");
		expect(middle.label).not.toContain("tail:");
		expect(middle.label).toContain("chain:41");
		const tail = planDispatch(
			{ ...label, after: "pueue:42" },
			{ command: "b", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(tail.effectiveOnCompletion).toBe("follow-up");
		expect(tail.afterList).toEqual([42]);
		expect(tail.addArgs).toContain("--after");
	});

	test("chains++: stale chain param rejects with migration error", () => {
		expect(() => planDispatch({ ...label, chain: "new" }, { command: "a", groupName: "g", workingDirectory: "/tmp" })).toThrow(/was removed.*after:/);
	});

	test("standalone-silent flags silent with no after deps; chain middles exempt", () => {
		// Chain-only: silent + no after = plan error; chain middles
		// (after-gated) and default follow-up never error.
		const standalone = planDispatch(
			{ ...label, onCompletion: "silent" },
			{ command: "echo hi", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(standalone.effectiveOnCompletion).toBe("silent");
		expect(standalone.silentError).toMatch(/requires after: deps/);
		const middle = planDispatch(
			{ ...label, onCompletion: "silent", after: "pueue:41" },
			{ command: "echo a", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(middle.silentError).toBeUndefined();
		const tail = planDispatch(
			{ ...label, after: "pueue:42" },
			{ command: "b", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(tail.silentError).toBeUndefined();
	});

	describe("chain-only silent plan error (strict)", () => {
		// Single seam: planDispatch refuses standalone `silent` for EVERY
		// caller — no confirmation param, no execute-layer guard to
		// bypass. The only question is afterList.length via parseAfterIds.
		const plan = (after?: string) => planDispatch(
			{ ...label, onCompletion: "silent", ...(after === undefined ? {} : { after }) },
			{ command: "echo hi", groupName: "g", workingDirectory: "/tmp" },
		);
		test("standalone silent is a plan error (no after, empty, delimiter-only)", () => {
			for (const after of [undefined, "", "   ", ",", ", ,"] as const) {
				const p = plan(after);
				expect(p.silentError).toMatch(/requires after: deps/);
			}
		});

		test("chain middles pass (after present)", () => {
			expect(plan("pueue:41").silentError).toBeUndefined();
			expect(plan("pueue:41, ").silentError).toBeUndefined();
		});

		test("malformed after fails as the same plan error (one verdict)", () => {
			// Divergence fixed: the old guard passed malformed ids while
			// planDispatch threw — now parseAfterIds throws inside the
			// plan, same isError path.
			expect(() => plan("bogus")).toThrow(/invalid after id/);
		});

		test("follow-up never errors", () => {
			const p = planDispatch(
				{ ...label, onCompletion: "follow-up" },
				{ command: "echo hi", groupName: "g", workingDirectory: "/tmp" },
			);
			expect(p.silentError).toBeUndefined();
		});
	});

	describe("rejectedForegroundOptions (foreground guard)", () => {
		// Pure seam moved here with the function (C1 Q1a; re-rate tidy):
		// ordering/wake params only the background path honors must
		// error loudly on an effective-foreground dispatch.
		test("after, worktree, priority, and delay are rejected", () => {
			expect(rejectedForegroundOptions({ after: "pueue:1" })).toContain("after");
			expect(rejectedForegroundOptions({ worktree: "/tmp/x" })).toContain("worktree");
			expect(rejectedForegroundOptions({ priority: 10 })).toContain("priority");
			expect(rejectedForegroundOptions({ delay: "10 seconds" })).toContain("delay");
		});

		test("non-default onCompletion is rejected; omitted or follow-up passes", () => {
			expect(rejectedForegroundOptions({ onCompletion: "silent" })).toContain("onCompletion");
			expect(rejectedForegroundOptions({})).toEqual([]);
			expect(rejectedForegroundOptions({ onCompletion: "follow-up" })).toEqual([]);
		});

		test("completionInstruction is foreground-rejected (runSingleAgent takes none); model/thinking pass through", () => {
			expect(rejectedForegroundOptions({ completionInstruction: "x" })).toEqual(["completionInstruction"]);
			expect(rejectedForegroundOptions({ background: false })).toEqual([]);
		});
	});

	describe("validateDispatchParams + formatDispatchRejection (C1 unified validator)", () => {
		// One interface for every rejection: both execute paths cross it
		// instead of assembling guard slices per call site. The error
		// text lives in exactly one builder (tone-parametrized).
		test("foreground run with queue opts rejects foreground-only", () => {
			const rs = validateDispatchParams({ after: "pueue:1", priority: 10 }, "foreground");
			expect(rs).toEqual([{ kind: "foreground-only", options: ["after", "priority"] }]);
		});

		test("background run skips the foreground-options guard", () => {
			expect(validateDispatchParams({ after: "pueue:1", priority: 10 }, "background")).toEqual([]);
		});

		test("silent is foreground-only rejected; background defers to the plan", () => {
			// Standalone-silent refusal lives in planDispatch.silentError
			// (single seam) — the validator only owns foreground-only.
			expect(validateDispatchParams({ onCompletion: "silent" }, "foreground")).toEqual([
				{ kind: "foreground-only", options: ["onCompletion"] },
			]);
			expect(validateDispatchParams({ onCompletion: "silent" }, "background")).toEqual([]);
		});

		test("clean dispatches pass in both modes", () => {
			expect(validateDispatchParams({ onCompletion: "follow-up" }, "foreground")).toEqual([]);
			expect(validateDispatchParams({ onCompletion: "silent", after: "pueue:1" }, "background")).toEqual([]);
		});

		test("formatter keeps one wording per tone", () => {
			const text = formatDispatchRejection([{ kind: "foreground-only", options: ["after"] }], "subagent");
			expect(text).toContain("background dispatches");
			expect(formatDispatchRejection([{ kind: "foreground-only", options: ["after"] }], "bg_task")).not.toBe(text);
			const fg = formatDispatchRejection([{ kind: "foreground-only", options: ["after"] }], "subagent");
			expect(fg).toContain("after");
			expect(fg).toContain("blocking agent");
			const fb = formatDispatchRejection([{ kind: "foreground-only", options: ["after"] }], "subagent", "no pueue");
			expect(fb).toContain("fell back to foreground (no pueue)");
		});

		test("composeSilentNote renders per tool, empty when not silent", () => {
			// №5: one composer beside formatDispatchRejection; both
			// dispatch paths call it verbatim instead of branching with
			// per-tool sentences.
			const bg = composeSilentNote({ silent: true, tool: "bg_task", taskId: "pueue:1" });
			const sub = composeSilentNote({ silent: true, tool: "subagent", taskId: "pueue:2" });
			expect(bg).toContain("this task will NEVER wake you");
			expect(bg).toContain("pueue:1");
			expect(sub).toContain("this agent will NEVER wake you");
			expect(sub).toContain("pueue:2");
			expect(composeSilentNote({ silent: false, tool: "bg_task", taskId: "pueue:1" })).toBe("");
		});

		test("guardDispatch owns foreground refusal (silent defers to the plan)", () => {
			// №2: one owner for validate → format → refuse; callers pass
			// raw params + resolved mode, tone lives inside.
			// Standalone-silent refusal lives in planDispatch.silentError,
			// not here — background silent passes the guard cleanly.
			expect(guardDispatch({ params: {}, mode: "background", tone: "bg_task" })).toBeUndefined();
			expect(guardDispatch({ params: { onCompletion: "silent" }, mode: "background", tone: "bg_task" }))
				.toBeUndefined();
			expect(guardDispatch({ params: { after: "pueue:1" }, mode: "foreground", tone: "subagent" }))
				.toContain("background dispatches");
			expect(guardDispatch({
				params: { after: "pueue:1" }, mode: "foreground", tone: "subagent", fallbackReason: "no pueue",
			})).toContain("fell back to foreground (no pueue)");
		});
	});

	test("extra segments ride the label (subagent identity)", () => {
		const plan = planDispatch(
			{ ...label, extra: ["subagent:scout", "task:look around"] },
			{ command: "pi ...", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(plan.label).toContain("subagent:scout");
		expect(plan.label).toContain("task:look around");
		// OCR high: addArgs must carry the FULL label (extra segments
		// included) — the daemon persists what addArgs sends, not what
		// the plan returns.
		const labelIdx = plan.addArgs.indexOf("--label");
		expect(labelIdx).toBeGreaterThan(-1);
		expect(plan.addArgs[labelIdx + 1]).toContain("subagent:scout");
		expect(plan.addArgs[labelIdx + 1]).toContain("task:look around");
	});

	test("omitted worktree keeps session cwd, no error", () => {
		const plan = planDispatch(label, { command: "echo hi", groupName: "g", workingDirectory: "/sess" });
		expect(plan.worktreeError).toBeUndefined();
		expect(plan.addArgs).toContain("/sess");
	});

	test("priority + delay shape add args and plan", () => {
		const plan = planDispatch(
			{ ...label, priority: 90, delay: "10 seconds" },
			{ command: "echo d", groupName: "g", workingDirectory: "/tmp" },
		);
		expect(plan.delayExpr).toBe("10 seconds");
		expect(plan.addArgs).toContain("--priority");
		expect(plan.addArgs).toContain("90");
	});
});

describe("dispatchTask", () => {
	test("post-add sequence runs markQueued → dispatched → blob → stamp → waiter → footer → catchUp", async () => {
		const r = runners();
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/tmp", r, label, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.numericId).toBe(41);
		expect(r.calls).toEqual([
			"sync", "add",
			"markQueued", "dispatched", "noteDispatch", "stamp", "waiter", "footer", "catchUp",
		]);
		expect(r.queued).toEqual([41]);
		expect(r.blobs).toEqual([41]);
		expect(r.waiters).toEqual([41]);
	});

	test("delayed dispatch skips the waiter (Stashed rc=124 rule)", async () => {
		const r = runners();
		const outcome = await dispatchTask("echo d", SID, ["g"], "/tmp", r, { ...label, delay: "10 seconds" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.plan.delayExpr).toBe("10 seconds");
		expect(r.waiters).toEqual([]);
		expect(r.calls).toContain("noteDispatch");
	});

	test("in-lock duplicate returns duplicateReason without add", async () => {
		const r = runners({ findDuplicate: () => ({ owner: "background" as const, command: "echo hi", taskId: 7 }) });
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/tmp", r, label, {
			duplicateReason: (c) => `already running as pueue:${c.taskId}`,
		});
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.duplicateReason).toContain("pueue:7");
		expect(r.addArgs).toEqual([]);
	});

	test("live daemon commands flow into syncPolicy (duplicate cache intact)", async () => {
		// Regression: syncPolicy once received command:"" for every live
		// task, wiping the duplicate-detection cache so findDuplicate
		// missed already-running tasks. Live commands must pass through.
		const seen: Array<{ id: number; command?: unknown }[]> = [];
		const live = [{ id: 7, command: "echo hi" }];
		const r = runners({
			listSessionTasks: async () => live,
			syncPolicy: (tasks) => { seen.push(tasks); },
			findDuplicate: (cmd) => seen.flat().some((t) => t.command === cmd) ? { owner: "background" as const, command: cmd, taskId: 7 } : undefined,
		});
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/tmp", r, label, {
			duplicateReason: () => "dup: echo hi already running",
		});
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.duplicateReason).toContain("already running");
		expect(seen.length).toBe(1);
		expect(seen[0]).toEqual([{ id: 7, command: "echo hi" }]);
		expect(r.addArgs).toEqual([]);
	});

	test("failed add throws with daemon detail", async () => {
		const r = runners({ pueueAdd: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
		await expect(dispatchTask("echo hi", SID, ["g"], "/tmp", r, label, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("boom");
	});

	describe("control inbox injection (#98)", () => {
		const subLabel = { ...label, extra: ["subagent:scout"] };
		const inboxExtra = { duplicateReason: () => "dup", controlInbox: true, subagentAgent: "scout" };

		test("mints an inbox, injects PI_AGENT_INBOX between stashed add and start, records it on the blob", async () => {
			const r = runners();
			const entries: NoteDispatchEntry[] = [];
			let minted = "";
			r.pueueEnvSet = async (id, key, value) => {
				r.calls.push("envset");
				minted = value;
				expect(id).toBe(41);
				expect(key).toBe("PI_AGENT_INBOX");
				return { code: 0, stdout: "", stderr: "" };
			};
			r.noteDispatch = (_sid, _id, entry) => { entries.push(entry); };
			const outcome = await dispatchTask("pi --mode json -p x", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(outcome.ok).toBe(true);
			// The add is stashed: --stashed sits before the "--" separator so
			// it can never leak into the task argv.
			const args = r.addArgs[0]!;
			expect(args.indexOf("--stashed")).toBeGreaterThan(-1);
			expect(args.indexOf("--stashed")).toBeLessThan(args.indexOf("--"));
			// Path shape: <bgTasksTmpDir()>/agent-<hash>-<id>.inbox
			expect(minted.endsWith(".inbox")).toBe(true);
			expect(minted.startsWith(bgTasksTmpDir())).toBe(true);
			expect(minted).toContain("agent-");
			expect(minted).toContain("-41");
			// Order: add → env set → start (the injection window).
			expect(r.calls.indexOf("add")).toBeLessThan(r.calls.indexOf("envset"));
			expect(r.calls.indexOf("envset")).toBeLessThan(r.calls.indexOf("start:41"));
			// The dispatch record carries the path for later steer/queue.
			expect(entries).toHaveLength(1);
			expect(entries[0]?.controlInbox).toBe(minted);
			rmSync(minted, { recursive: true, force: true });
		});

		test("C1: the dispatch record (with controlInbox) is persisted BEFORE pueue start", async () => {
			const r = runners();
			const entries: NoteDispatchEntry[] = [];
			let minted = "";
			r.pueueEnvSet = async (_id, _key, value) => {
				r.calls.push("envset");
				minted = value;
				return { code: 0, stdout: "", stderr: "" };
			};
			r.noteDispatch = (_sid, _id, entry) => { entries.push(entry); r.calls.push("noteDispatch"); };
			const outcome = await dispatchTask("pi --mode json -p x", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(outcome.ok).toBe(true);
			// C1: noteDispatch (which records controlInbox) must precede pueue
			// start, so a /reload in the start→persist window cannot lose the
			// record and leave the task permanently unsteerable.
			expect(r.calls.indexOf("noteDispatch")).toBeGreaterThan(-1);
			expect(r.calls.indexOf("noteDispatch")).toBeLessThan(r.calls.indexOf("start:41"));
			expect(entries).toHaveLength(1);
			expect(entries[0]?.controlInbox).toBe(minted);
			rmSync(minted, { recursive: true, force: true });
		});

		test("C1: the managed (worktree) path also persists the record BEFORE start", async () => {
			// The subagent tool passes BOTH `worktree` and `controlInbox`, so a
			// worktree-dispatched subagent gets a control inbox too — and it
			// takes the managed path. Before this fix the managed path
			// persisted the record AFTER start, leaving the same /reload
			// window open for every worktree-dispatched subagent.
			const r = runners({
				claimEphemeral: async () => ({ claimed: true as const, path: "/wt/claimed" }),
				createEphemeral: async () => ({ ok: true as const }),
				removeEphemeral: async () => {},
				settleEphemeral: () => {},
			});
			let minted = "";
			r.pueueEnvSet = async (_id, _key, value) => {
				minted = value;
				return { code: 0, stdout: "", stderr: "" };
			};
			const outcome = await dispatchTask(
				"pi --mode json -p x",
				SID,
				["g"],
				"/tmp",
				r,
				{ ...subLabel, worktree: "ephemeral" },
				inboxExtra,
			);
			expect(outcome.ok).toBe(true);
			expect(r.calls.indexOf("noteDispatch")).toBeGreaterThan(-1);
			expect(r.calls.indexOf("noteDispatch")).toBeLessThan(r.calls.indexOf("start:41"));
			if (minted !== "") rmSync(minted, { recursive: true, force: true });
		});

		test("C1: a failed start removes the dispatch record it had already persisted", async () => {
			// The record is written BEFORE the start, so a failed start must
			// take it with the task and the inbox. A surviving blob would
			// later vanish-note a task that never ran.
			const r = runners();
			r.pueueEnvSet = async () => ({ code: 0, stdout: "", stderr: "" });
			r.pueueStart = async () => ({ code: 1, stdout: "", stderr: "start refused" });
			const removed: number[] = [];
			r.removeDispatch = (id: number) => { removed.push(id); };
			const outcome = await dispatchTask("pi --mode json -p x", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(outcome.ok).toBe(false);
			expect(r.calls.indexOf("noteDispatch")).toBeGreaterThan(-1);
			// The record is dropped exactly once, for the task that failed.
			expect(removed).toEqual([41]);
		});

		test("two inbox dispatches mint distinct paths", async () => {
			const minted: string[] = [];
			const r = runners({
				pueueEnvSet: async (_id, _key, value) => {
					minted.push(value);
					return { code: 0, stdout: "", stderr: "" };
				},
			});
			// Same fake id (41) twice — the -<n> suffix must still separate them.
			await dispatchTask("pi a", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			await dispatchTask("pi b", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(minted).toHaveLength(2);
			expect(minted[0]).not.toBe(minted[1]);
			for (const dir of minted) rmSync(dir, { recursive: true, force: true });
		});

		test("a failed env injection reports the reason, never starts, and removes the minted inbox", async () => {
			let minted = "";
			const r = runners({
				pueueEnvSet: async (_id, _key, value) => {
					minted = value;
					return { code: 1, stdout: "", stderr: "env set denied" };
				},
			});
			const outcome = await dispatchTask("pi x", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(outcome.ok).toBe(false);
			if (outcome.ok) return;
			expect(outcome.duplicateReason).toContain("control inbox injection failed");
			expect(outcome.duplicateReason).toContain("env set denied");
			expect(r.calls).not.toContain("start:41");
			// The minted dir is rolled back — no orphan inbox left behind.
			expect(minted).not.toBe("");
			expect(existsSync(minted)).toBe(false);
		});

		test("a dispatch needing injection fails loud when the runner is not wired", async () => {
			const r = runners(); // no pueueEnvSet — same shape as a stale host
			const outcome = await dispatchTask("pi x", SID, ["g"], "/tmp", r, subLabel, inboxExtra);
			expect(outcome.ok).toBe(false);
			if (outcome.ok) return;
			expect(outcome.duplicateReason).toContain("pueueEnvSet runner is not wired");
			expect(r.calls).not.toContain("start:41");
		});

		test("a delayed inbox dispatch injects the env but stays Stashed for the daemon", async () => {
			let minted = "";
			const r = runners({
				pueueEnvSet: async (_id, _key, value) => {
					minted = value;
					return { code: 0, stdout: "", stderr: "" };
				},
			});
			const outcome = await dispatchTask("pi x", SID, ["g"], "/tmp", r, { ...subLabel, delay: "10 seconds" }, inboxExtra);
			expect(outcome.ok).toBe(true);
			// No manual start: `pueue wait` would hang on a Stashed task and
			// the daemon releases it when the delay elapses — env already set.
			expect(r.calls).not.toContain("start:41");
			expect(r.waiters).toEqual([]);
			if (minted !== "") rmSync(minted, { recursive: true, force: true });
		});

		test("a shell dispatch mints nothing: no stash, no env set, no start", async () => {
			const r = runners();
			const outcome = await dispatchTask("echo hi", SID, ["g"], "/tmp", r, label, {
				duplicateReason: () => "dup",
			});
			expect(outcome.ok).toBe(true);
			expect(r.addArgs[0]).not.toContain("--stashed");
			expect(r.calls).not.toContain("start:41");
			expect(r.calls).not.toContain("envset");
		});
	});
});

describe("resolveWorktreePathSelector (U1 Phase 1)", () => {
	const probe = (dir: string) => {
		if (dir === "/repo/wt") return { canonical: "/repo/wt", isDir: true, inGitRepo: true };
		if (dir === "/repo/file.txt") return { canonical: "/repo/file.txt", isDir: false, inGitRepo: true };
		if (dir === "/nogit/wt") return { canonical: "/nogit/wt", isDir: true, inGitRepo: false };
		return null;
	};
	test("undefined/empty means session cwd (no-op)", () => {
		expect(resolveWorktreePathSelector(undefined, probe)).toEqual({ ok: true, directory: "" });
		expect(resolveWorktreePathSelector("   ", probe)).toEqual({ ok: true, directory: "" });
	});
	test("valid absolute in-repo dir resolves", () => {
		expect(resolveWorktreePathSelector("/repo/wt", probe)).toEqual({ ok: true, directory: "/repo/wt" });
	});
	test("relative path rejected (Phase 1 absolute-only)", () => {
		const r = resolveWorktreePathSelector("wt", probe);
		expect(r.ok).toBe(false);
	});
	test("nonexistent path rejected loudly", () => {
		const r = resolveWorktreePathSelector("/nope", probe);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("does not exist");
	});
	test("file (not dir) rejected", () => {
		const r = resolveWorktreePathSelector("/repo/file.txt", probe);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("not a directory");
	});
	test("non-git dir rejected", () => {
		const r = resolveWorktreePathSelector("/nogit/wt", probe);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain("not inside a git repository");
	});
	test("non-string rejected", () => {
		expect(resolveWorktreePathSelector(42, probe).ok).toBe(false);
	});
});

describe("resolveWorktreeSelector (U2 R10-named)", () => {
	const probe = (dir: string) => {
		if (dir === "/sess") return { canonical: "/repo", isDir: true, inGitRepo: true };
		if (dir === "/repo/wt") return { canonical: "/repo/wt", isDir: true, inGitRepo: true };
		return null;
	};
	// A probe over an in-memory tree, so these pin the ladder without touching a
	// real filesystem: /repo exists and is writable, and nothing else does.
	const placementProbe = (extra: { dirs?: string[]; unwritable?: string[] } = {}) => {
		const dirs = new Set(["/repo", ...(extra.dirs ?? [])]);
		const unwritable = new Set(extra.unwritable ?? []);
		return {
			join: join,
			basename: (p: string) => p.split("/").filter(Boolean).pop() ?? "",
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
			isDir: (p: string) => dirs.has(p),
			isWritable: (p: string) => !unwritable.has(p),
			readFile: () => null,
			writeFile: () => {},
			writeFileExclusive: () => {},
			mkdirp: () => {},
			listDir: (p: string) =>
				[...dirs]
					.filter((d) => d.startsWith(`${p}/`) && !d.slice(p.length + 1).includes("/"))
					.map((d) => d.slice(p.length + 1)),
			home: "/home/u",
		};
	};

	test("bare name resolves under the in-repo default", () => {
		expect(resolveWorktreeSelector("perf-fix", "/sess", probe, placementProbe())).toEqual({
			ok: true,
			directory: "/repo/.worktrees/perf-fix",
		});
	});
	test("nested name flattens", () => {
		expect(resolveWorktreeSelector("user/feat", "/sess", probe, placementProbe())).toEqual({
			ok: true,
			directory: "/repo/.worktrees/user+feat",
		});
	});
	test("an existing worktrees dir of any name wins over the default", () => {
		// The selector and the lifecycle must agree, or one consumer writes to
		// .worktrees while the other reads from .pi/worktrees (issue #34).
		expect(
			resolveWorktreeSelector("perf-fix", "/sess", probe, placementProbe({ dirs: ["/repo/.pi/worktrees"] })),
		).toEqual({ ok: true, directory: "/repo/.pi/worktrees/perf-fix" });
	});
	test("an unwritable root puts named trees in the global fallback", () => {
		expect(
			resolveWorktreeSelector("perf-fix", "/sess", probe, placementProbe({ unwritable: ["/repo"] })),
		).toEqual({ ok: true, directory: "/home/u/.pi/agent/worktrees/repo/perf-fix" });
	});
	test("an explicit override wins at plan time too", () => {
		// Plan and claim must agree, or the preview names a different tree than the
		// one the claim creates.
		expect(
			resolveWorktreeSelector("perf-fix", "/sess", probe, placementProbe(), "/custom/trees"),
		).toEqual({ ok: true, directory: "/custom/trees/perf-fix" });
	});
	test("a non-git session cwd is marked refused, not just ok:false", () => {
		// Otherwise planDispatch's named-selector tolerance treats it as "dir not
		// created yet" and the refusal surfaces as a holder conflict.
		const noRepo = (dir: string) => (dir === "/sess" ? { canonical: "/sess", isDir: true, inGitRepo: false } : null);
		const r = resolveWorktreeSelector("perf-fix", "/sess", noRepo, placementProbe());
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.refused).toBe(true);
	});
	test("a volatile repo is a refusal at plan time, never a throw", () => {
		const tmpProbe = (dir: string) =>
			dir === "/sess" ? { canonical: "/tmp/repo", isDir: true, inGitRepo: true } : null;
		const r = resolveWorktreeSelector("perf-fix", "/sess", tmpProbe, placementProbe());
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toMatch(/volatile/);
	});
	test("invalid slug fails before any side effect", () => {
		expect(resolveWorktreeSelector("../x", "/sess", probe).ok).toBe(false);
	});
	test("team: form fails loud as reserved; ephemeral defers to hooks", () => {
		const e = resolveWorktreeSelector("ephemeral", "/sess", probe);
		expect(e).toEqual({ ok: true, directory: "" });
		const t = resolveWorktreeSelector("team:alpha", "/sess", probe);
		expect(t.ok).toBe(false);
		if (!t.ok) expect(t.error).toContain("no-op");
	});
	test("absolute path keeps U1 behavior", () => {
		expect(resolveWorktreeSelector("/repo/wt", "/sess", probe)).toEqual({ ok: true, directory: "/repo/wt" });
	});
});

describe("ephemeral lifecycle hooks (U4b)", () => {
	const hooks = (over: Partial<DispatchRunners> = {}) => {
		const claimed: string[] = [];
		const settled: Array<{ slug: string; kept: unknown }> = [];
		const base = {
			claimed, settled,
			claimEphemeral: async (slug: string) => { claimed.push(slug); return { claimed: true as const, path: `/wt/${slug}` }; },
			createEphemeral: async (_slug: string) => ({ ok: true as const, baseSha: "base" }),
			removeEphemeral: async (_slug: string, _path: string) => {},
			settleEphemeral: (slug: string, kept: { path: string; branch: string; taskId: number; baseSha?: string } | undefined) => { settled.push({ slug, kept }); },
		};
		return { base, over: over as Partial<typeof base> };
	};
	const withHooks = (over: Partial<DispatchRunners> = {}) => {
		const claimed: string[] = [];
		const settled: Array<{ slug: string; kept: unknown }> = [];
		const live: Partial<DispatchRunners> = {
			claimEphemeral: (slug: string, path: string, branch: string) => { claimed.push(slug); return (over.claimEphemeral ?? (async () => ({ claimed: true as const, path: "/wt/claimed" }))) (slug, path, branch); },
			createEphemeral: (slug: string, path: string, branch: string, signal?: AbortSignal) => (over.createEphemeral ?? (async () => ({ ok: true as const, baseSha: "base" })))(slug, path, branch, signal),
			removeEphemeral: (slug: string, path: string) => (over.removeEphemeral ?? (async () => {}))(slug, path),
			settleEphemeral: (slug: string, kept: { path: string; branch: string; taskId: number; baseSha?: string } | undefined) => { settled.push({ slug, kept }); (over.settleEphemeral ?? (() => {}))(slug, kept); },
		};
		const rest = { ...over } as Record<string, unknown>;
		delete rest.claimEphemeral; delete rest.createEphemeral; delete rest.removeEphemeral; delete rest.settleEphemeral;
		return { r: runners({ ...live, ...rest }), claimed, settled };
	};
	test("ephemeral plan without hooks fails loud at plan time", () => {
		const plan = planDispatch({ ...label, worktree: "ephemeral" }, { command: "echo hi", groupName: "g", workingDirectory: "/sess" });
		expect(plan.worktreeError).toContain("needs the worktree lifecycle");
	});
	test("claim → create → settle happy path returns the ephemeral claim", async () => {
		const { r, claimed, settled } = withHooks();
		const h = { claimed, settled };
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.ephemeral?.slug).toBe("pi-agent-41");
		expect(outcome.ephemeral?.taskId).toBe(41);
		expect(outcome.ephemeral?.path).toBe("/wt/claimed");
		// U4b fix: settle carries the REAL branch create made (pending
		// slug) — dirs are never moved, so the record stays truthful.
		// Only the slug becomes pi-agent-<id>.
		expect(outcome.ephemeral?.branch).toBe(`worktree-${h.claimed[0]}`);
		expect(outcome.ephemeral?.baseSha).toBe("base");
		expect(h.claimed.length).toBe(1);
		expect(h.settled.length).toBe(1);
		expect(h.settled[0]!.kept).toEqual({ path: "/wt/claimed", branch: `worktree-${h.claimed[0]}`, taskId: 41, baseSha: "base" });
		// Stashed-shape: positional add shape is covered by the --stashed-before--- test below.
		expect(r.calls).toContain("start:41");
	});
	test("denied claim rolls back and refuses without add", async () => {
		const claimed: string[] = [];
		const settled: Array<{ slug: string; kept: unknown }> = [];
		const h = { claimed, settled };
		const r = runners({
			claimEphemeral: async (slug: string) => { claimed.push(slug); return { claimed: false as const }; },
			createEphemeral: async () => ({ ok: true as const, baseSha: "base" }),
			removeEphemeral: async () => {},
			settleEphemeral: (slug: string, kept: unknown) => { settled.push({ slug, kept }); },
		});
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.duplicateReason).toContain("claim denied");
		expect(r.addArgs).toEqual([]);
		expect(h.settled.length).toBe(1);
		expect(h.settled[0]!.kept).toBeUndefined();
	});
	test("failed create rolls back and throws (never run unisolated)", async () => {
		const { r, claimed, settled } = withHooks({ createEphemeral: async () => ({ ok: false as const, error: "boom" }) });
		const h = { claimed, settled };
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("never run unisolated");
		expect(h.settled.length).toBe(1);
		expect(h.settled[0]!.kept).toBeUndefined();
	});
	test("OCR high: failed create removes the stranded Stashed task", async () => {
		const removedIds: number[] = [];
		const { r } = withHooks({
			createEphemeral: async () => ({ ok: false as const, error: "boom" }),
			pueueRemove: async (id: number) => { removedIds.push(id); return { code: 0, stdout: "", stderr: "" }; },
		});
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("stranded Stashed task pueue:41 removed");
		expect(removedIds).toEqual([41]);
	});
	test("OCR high: remove failure reported, original error preserved", async () => {
		const { r } = withHooks({
			createEphemeral: async () => ({ ok: false as const, error: "boom" }),
			pueueRemove: async () => ({ code: 1, stdout: "", stderr: "denied" }),
		});
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("remove failed: denied");
	});
	test("OCR medium: lock/add throw rolls back the claim (no leak)", async () => {
		const removed: string[] = [];
		const settled: Array<{ slug: string; kept: unknown }> = [];
		let calls = 0;
		const r = runners({
			claimEphemeral: async (slug: string) => ({ claimed: true as const, path: `/wt/${slug}` }),
			createEphemeral: async () => ({ ok: true as const, baseSha: "base" }),
			removeEphemeral: async (_slug: string, path: string) => { removed.push(path); },
			settleEphemeral: (slug: string, kept: unknown) => { settled.push({ slug, kept }); },
			groupRun: async (_group, op, _sig) => {
				calls++;
				const out = await op();
				// Throw only on the lock/add section (2nd groupRun): the
				// claim (1st) succeeds, so rollback has something to drop.
				if (calls >= 2) throw new Error("lock lost");
				return out;
			},
		});
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("lock lost");
		expect(removed.length).toBe(1);
		expect(settled.length).toBe(1);
		expect(settled[0]!.kept).toBeUndefined();
	});
	test("OCR high: resumed named rollback keeps the adopted tree+row", async () => {
		const removed: string[] = [];
		const { r, settled } = withHooks({
			claimEphemeral: async (slug: string) => ({ claimed: true as const, path: `/wt/${slug}`, resumed: true }),
			createEphemeral: async () => ({ ok: false as const, error: "boom" }),
			removeEphemeral: async (_slug: string, path: string) => { removed.push(path); },
		});
		await expect(dispatchTask("echo hi", SID, ["g"], process.cwd(), r, { ...label, worktree: "feat" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("never run unisolated");
		// Adopted dir/branch AND adopted row predate us — rollback
		// touches neither (no rmdir, no settle-drop).
		expect(removed).toEqual([]);
		expect(settled).toEqual([]);
	});
	test("withWorkingDirectory rewrites the dir, throws when the flag is missing (never unisolated)", async () => {
		const { withWorkingDirectory } = await import("./task-dispatch.ts");
		expect(withWorkingDirectory(["add", "--working-directory", "/sess", "--", "echo hi"], "/wt/x"))
			.toEqual(["add", "--working-directory", "/wt/x", "--", "echo hi"]);
		expect(() => withWorkingDirectory(["add", "--", "echo hi"], "/wt/x")).toThrow("refusing to run unisolated");
	});
	test("failed create rolls back claimed dir + placeholder (never run unisolated)", async () => {
		const removed: Array<{ slug: string; path: string }> = [];
		const { r, settled } = withHooks({
			createEphemeral: async () => ({ ok: false as const, error: "git boom" }),
			removeEphemeral: async (slug: string, path: string) => { removed.push({ slug, path }); },
		});
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("never run unisolated");
		expect(removed.length).toBe(1);
		expect(removed[0]!.path).toBe("/wt/claimed");
		expect(settled.length).toBe(1);
		expect(settled[0]!.kept).toBeUndefined();
		// Stashed-shape: the add already happened (Stashed), so one add
		// call exists — but no start call follows a failed create.
		expect(r.addArgs.length).toBe(1);
	});
	test("ephemeral + delay refuses loud (start would kill the delay)", async () => {
		const { r, settled } = withHooks();
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral", delay: "10 seconds" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.duplicateReason).toContain("cannot be combined with delay");
		expect(r.addArgs).toEqual([]);
		expect(settled.length).toBe(1);
		expect(settled[0]!.kept).toBeUndefined();
	});
	test("missing pueueStart runner rolls back Stashed add (never unisolated)", async () => {
		const { claimed, settled } = withHooks();
		const live = {
			claimEphemeral: async (slug: string) => { claimed.push(slug); return { claimed: true as const, path: "/wt/claimed" }; },
			createEphemeral: async () => ({ ok: true as const, baseSha: "base" }),
			removeEphemeral: async () => {},
			settleEphemeral: (slug: string, kept: unknown) => { settled.push({ slug, kept }); },
		};
		// runners() supplies pueueStart by default — strip it to prove loud failure.
		const r = runners({ ...live, pueueStart: undefined });
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("start unsupported");
		expect(settled.length).toBe(1);
		expect(settled[0]!.kept).toBeUndefined();
	});
	test("withStashed inserts after add; trailing --stashed would leak into task argv", async () => {
		const { withStashed } = await import("./task-dispatch.ts");
		expect(withStashed(["add", "--working-directory", "/wt", "--", "echo hi"]))
			.toEqual(["add", "--stashed", "--working-directory", "/wt", "--", "echo hi"]);
		expect(() => withStashed(["start", "41"])).toThrow("refusing to run unisolated");
	});
	test("ephemeral add carries --stashed before -- (not inside task argv)", async () => {
		const { r } = withHooks();
		await dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		});
		const args = r.addArgs[0]!;
		const dashdash = args.indexOf("--");
		// --stashed must precede the "--" separator, with --working-directory rewritten.
		expect(args.slice(0, 3)).toEqual(["add", "--stashed", "--print-task-id"]);
		expect(args.indexOf("--stashed")).toBeLessThan(dashdash);
		expect(args.slice(dashdash)).toEqual(["--", "echo hi"]);
		expect(args).toContain("/wt/claimed");
	});
	test("failed pueue add rolls back the placeholder", async () => {
		const { r, claimed, settled } = withHooks({ pueueAdd: async () => ({ code: 1, stdout: "", stderr: "boom" }) });
		const h = { claimed, settled };
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("boom");
		expect(h.settled.length).toBe(1);
		expect(h.settled[0]!.kept).toBeUndefined();
	});
});

describe("holder block (U6 R6)", () => {
	// Real-dir holder tests: dispatch validates absolute selectors with the
	// real fs probe, so the tree dir must exist, be canonical, and sit in
	// a git repo. The checkout itself satisfies all three.
	const WT = process.cwd();
	test("second concurrent holder refused, sequential after: successor passes", async () => {
		const running: PueueTask[] = [{ id: 41, path: WT, status: { Running: {} } }];
		const r = runners({
			listSessionTasks: async () => running,
			findHolderConflict: ({ directory, afterList }, liveTasks) => {
				const holders = runningHoldersIn(liveTasks as PueueTask[], directory);
				const blocker = holders.find((t) => !afterList.includes(t.id));
				return blocker ? { taskId: blocker.id } : undefined;
			},
		});
		const blocked = await dispatchTask("echo b", SID, ["g"], "/sess", r, { ...label, worktree: WT }, {
			duplicateReason: () => "dup",
		});
		expect(blocked.ok).toBe(false);
		if (blocked.ok) return;
		expect(blocked.duplicateReason).toContain("pueue:41");
		const chained = await dispatchTask("echo c", SID, ["g"], "/sess", r, { ...label, worktree: WT, after: "pueue:41" }, {
			duplicateReason: () => "dup",
		});
		expect(chained.ok).toBe(true);
	});
	test("queued holder does not block (grill Q7)", async () => {
		const queued: PueueTask[] = [{ id: 41, path: WT, status: { Queued: {} } }];
		const r = runners({
			listSessionTasks: async () => queued,
			findHolderConflict: (_input, liveTasks) => {
				const holders = runningHoldersIn(liveTasks as PueueTask[], WT);
				return holders.length > 0 ? { taskId: holders[0]!.id } : undefined;
			},
		});
		const outcome = await dispatchTask("echo b", SID, ["g"], "/sess", r, { ...label, worktree: WT }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
	});
	test("omitted selector skips the block (session cwd uncapped)", async () => {
		const running = [{ id: 41, path: WT, status: { Running: {} } }];
		let checked = false;
		const r = runners({
			listSessionTasks: async () => running,
			findHolderConflict: () => { checked = true; return undefined; },
		});
		const outcome = await dispatchTask("echo b", SID, ["g"], "/sess", r, label, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		expect(checked).toBe(false);
	});
});

const namedHooksShim = (over: Partial<DispatchRunners> = {}) => {
	const claimed: string[] = [];
	const settled: Array<{ slug: string; kept: unknown }> = [];
	const holderDirs: string[] = [];
	const live: Partial<DispatchRunners> = {
		claimEphemeral: async (slug: string) => { claimed.push(slug); return { claimed: true as const, path: `/wt/${slug}` }; },
		createEphemeral: async () => ({ ok: true as const, baseSha: "base" }),
		removeEphemeral: async () => {},
		settleEphemeral: (slug: string, kept: unknown) => { settled.push({ slug, kept }); },
		findHolderConflict: ({ directory, afterList }: { directory: string; afterList: number[] }, live: unknown[]) => {
			holderDirs.push(directory);
			const holders = runningHoldersIn(live as PueueTask[], directory);
			const blocker = holders.find((t) => !afterList.includes(t.id));
			return blocker ? { taskId: blocker.id } : undefined;
		},
	};
	const rest = { ...over } as Record<string, unknown>;
	for (const k of ["claimEphemeral", "createEphemeral", "removeEphemeral", "settleEphemeral", "findHolderConflict"] as const) delete rest[k];
	const extra = over as Partial<typeof live>;
	const r = runners({ ...live, ...extra, ...rest });
	// Both keys: N1 tests use `base`, OCR tests use `r`.
	return { r, base: r, claimed, settled, holderDirs };
};

describe("named create-or-resume (N1 dispatch)", () => {
	// Named dispatches ride the stashed-shape runners with the stable
	// slug: claim adopts (resume), holder blocks concurrent entry, the
	// tree dir (not plan.worktreeDir — unknown until claimed) is the
	// block key, settle keeps the stable slug.
	const namedHooks = (over: Record<string, unknown> = {}) => namedHooksShim(over as Partial<DispatchRunners>);
	test("named happy path settles under the stable slug", async () => {
		const { base, claimed, settled } = namedHooks();
		// Named plan-time resolution probes the session cwd (must be a
		// real git dir) — claim/create/settle stay stubbed.
		const outcome = await dispatchTask("echo hi", SID, ["g"], process.cwd(), base, { ...label, worktree: "feat" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		expect(outcome.ephemeral?.slug).toBe("feat");
		expect(outcome.ephemeral?.path).toBe("/wt/feat");
		expect(outcome.ephemeral?.branch).toBe("worktree-feat");
		expect(claimed).toEqual(["feat"]);
		expect(settled.length).toBe(1);
	});
	test("named holder check keys on the claimed dir (not plan dir)", async () => {
		const { base, holderDirs } = namedHooks();
		const outcome = await dispatchTask("echo hi", SID, ["g"], process.cwd(), base, { ...label, worktree: "feat" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
		// Plan-time dir is "" for named (tree unknown until claimed);
		// the block must see the real claimed dir instead.
		expect(holderDirs).toEqual(["/wt/feat"]);
	});
	test("second concurrent named holder refused; after-gated passes", async () => {
		const running: PueueTask[] = [{ id: 41, path: "/wt/feat", status: { Running: {} } }];
		const { base } = namedHooks({ listSessionTasks: async () => running });
		const blocked = await dispatchTask("echo b", SID, ["g"], process.cwd(), base, { ...label, worktree: "feat" }, {
			duplicateReason: () => "dup",
		});
		expect(blocked.ok).toBe(false);
		if (blocked.ok) return;
		expect(blocked.duplicateReason).toContain("pueue:41");
		const chained = await dispatchTask("echo c", SID, ["g"], process.cwd(), base, { ...label, worktree: "feat", after: "pueue:41" }, {
			duplicateReason: () => "dup",
		});
		expect(chained.ok).toBe(true);
	});
	test("worktreeKindFor classifies ephemeral / named / other", async () => {
		const { worktreeKindFor } = await import("./task-dispatch.ts");
		expect(worktreeKindFor("ephemeral")).toMatchObject({ kind: "ephemeral" });
		expect(worktreeKindFor("feat")).toMatchObject({ kind: "named", slug: "feat" });
		expect(worktreeKindFor("team:x")).toBeUndefined();
		expect(worktreeKindFor("/abs/path")).toBeUndefined();
		expect(worktreeKindFor(undefined)).toBeUndefined();
	});
	test("OCR R2-A: traversal name still refused at plan time", async () => {
		const { planDispatch } = await import("./task-dispatch.ts");
		const plan = planDispatch({ ...label, worktree: "../foo" }, { command: "echo hi", groupName: "g", workingDirectory: process.cwd() }, "follow-up", undefined, {
			claimEphemeral: async () => ({ claimed: true as const, path: "/wt/x" }),
			createEphemeral: async () => ({ ok: true as const }),
			removeEphemeral: async () => {},
			settleEphemeral: () => {},
		});
		expect(plan.worktreeError).toBeDefined();
	});
	test("OCR R2: create/start throw routes through rollback+remove", async () => {
		const removedIds: number[] = [];
		const removed: string[] = [];
		const throwing = async (): Promise<{ ok: true; baseSha: string }> => { throw new Error("spawn ENOENT"); };
		const { r } = namedHooksShim({
			createEphemeral: throwing,
			removeEphemeral: async (_s: string, p: string) => { removed.push(p); },
			pueueRemove: async (id: number) => { removedIds.push(id); return { code: 0, stdout: "", stderr: "" }; },
		});
		await expect(dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "ephemeral" }, {
			duplicateReason: () => "dup",
		})).rejects.toThrow("spawn ENOENT");
		expect(removedIds).toEqual([41]);
		// Rollback removes the actually-claimed pending path (the shim
		// claims /wt/<pending-slug>, not /wt/claimed).
		expect(removed.length).toBe(1);
		expect(removed[0]!.startsWith("/wt/ephemeral-pending-")).toBe(true);
	});
});

describe("dispatchTask worktree (U1)", () => {
	test("valid worktree swaps --working-directory (stubbed probe)", () => {
		const probe = () => ({ canonical: "/repo/wt", isDir: true, inGitRepo: true });
		const plan = planDispatch({ ...label, worktree: "/repo/wt" }, { command: "echo hi", groupName: "g", workingDirectory: "/sess" }, "follow-up", probe);
		expect(plan.worktreeError).toBeUndefined();
		expect(plan.addArgs[plan.addArgs.indexOf("--working-directory") + 1]).toBe("/repo/wt");
	});
	test("invalid worktree surfaces worktreeError on the plan", () => {
		const probe = () => null;
		const plan = planDispatch({ ...label, worktree: "/nope" }, { command: "echo hi", groupName: "g", workingDirectory: "/sess" }, "follow-up", probe);
		expect(plan.worktreeError).toContain("does not exist");
		expect(plan.addArgs[plan.addArgs.indexOf("--working-directory") + 1]).toBe("/sess");
	});
	test("omitted worktree keeps session cwd end-to-end", async () => {
		const r = runners();
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/sess", r, label, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(true);
	});
	test("invalid worktree refuses without add", async () => {
		const r = runners();
		const outcome = await dispatchTask("echo hi", SID, ["g"], "/sess", r, { ...label, worktree: "/nope" }, {
			duplicateReason: () => "dup",
		});
		expect(outcome.ok).toBe(false);
		if (outcome.ok) return;
		expect(outcome.duplicateReason).toContain("bg_task refused");
		expect(r.addArgs).toEqual([]);
	});
});
