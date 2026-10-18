import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerSubtaskCommand, resolveSubtaskSession, subtaskSessionArgs } from "./subagent.ts";

// SCOPE — these tests pin the two things a `/subtask` child can silently get
// wrong, plus the arg swap that carries the fork to the child process.
//
// 1. WHERE the fork file lands. Pi's `pi -c` discovery is non-recursive and
//    picks the largest-mtime *.jsonl in a session directory. A fork written
//    loose beside its parent would hijack the user's next `pi -c` onto a
//    still-running child. The nesting below is the guard, so it is asserted.
// 2. THAT the fork exists on disk at that nested path. Nothing else in the
//    resolver creates `forks/` — the `SessionManager` constructor creates the
//    `sessionDir` it is handed, so the fork only lands there if `sessionDir`
//    is threaded through. Dropping it still returns a path, just one sitting
//    beside the parent, so the on-disk assertion is what pins the wiring.
//
// The dispatch itself is NOT covered: runSingleAgentBackground spawns pueue and
// a real `pi` process, and this repo has no mocking framework (see
// subagent.test.ts for the same boundary). The command handler is pinned only
// as far as its guards: the refusal branch returns before any dispatch, and
// the blank plan's dispatch is pinned at the resolver level instead.

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeParentSession(): { file: string; dir: string } {
	const dir = makeTmpDir("subtask-fork-");
	const parent = SessionManager.create(process.cwd(), dir);
	parent.appendMessage({ role: "user", content: "hello from parent", timestamp: Date.now() });
	const file = parent.getSessionFile();
	if (!file) throw new Error("test setup: parent session did not persist");
	return { file, dir };
}

describe("subtask session resolution", () => {
	test("plans a blank child when the session has no conversation yet", () => {
		// A real file on purpose: it pins that a persisted-but-empty session
		// degrades to blank instead of refusing — the refusal is reserved for
		// a conversation whose file is gone.
		const { file } = makeParentSession();
		const resolved = resolveSubtaskSession({
			getSessionFile: () => file,
			getLeafId: () => null,
		});
		expect(resolved.mode).toBe("blank");
		if (resolved.mode !== "blank") return;
		expect(resolved.note).toContain("no conversation");
	});

	test("plans a blank child when nothing is persisted yet", () => {
		const resolved = resolveSubtaskSession({
			getSessionFile: () => undefined,
			getLeafId: () => null,
		});
		expect(resolved.mode).toBe("blank");
	});

	test("refuses when a conversation exists but no session file is assigned", () => {
		// Pins the rule the degradation must not cross: context that existed is
		// never dropped into a blank child.
		const resolved = resolveSubtaskSession({
			getSessionFile: () => undefined,
			getLeafId: () => "leaf-1",
		});
		expect(resolved.mode).toBe("refused");
		if (resolved.mode !== "refused") return;
		expect(resolved.reason).toContain("saved to disk");
	});

	test("refuses a session file that is not on disk, naming the real cause", () => {
		const resolved = resolveSubtaskSession({
			getSessionFile: () => path.join(makeTmpDir("subtask-missing-"), "never-written.jsonl"),
			getLeafId: () => "leaf-1",
		});
		expect(resolved.mode).toBe("refused");
		if (resolved.mode !== "refused") return;
		// Not the SDK's "Entry <leaf> not found", which names the wrong problem.
		expect(resolved.reason).toContain("saved to disk");
		expect(resolved.reason).not.toContain("Entry");
	});

	test("refuses when branching fails, instead of degrading to a blank child", () => {
		// A bogus leaf id makes the SDK's createBranchedSession throw
		// "Entry <leaf> not found"; the resolver's catch must land in
		// refused — never blank, or a regression would silently drop the
		// parent's conversation. (OCR review finding on PR #20.)
		const { file, dir } = makeParentSession();
		const resolved = resolveSubtaskSession({
			getSessionFile: () => file,
			getLeafId: () => "nonexistent-leaf",
		});
		expect(resolved.mode).toBe("refused");
		if (resolved.mode !== "refused") return;
		expect(resolved.reason).toContain("could not fork this session");
	});

	test("nests the fork under a per-parent forks/ dir so `pi -c` cannot pick it up", () => {
		const { file, dir } = makeParentSession();
		const parent = SessionManager.open(file, dir);
		const resolved = resolveSubtaskSession({ getSessionFile: () => file, getLeafId: () => parent.getLeafId() });

		expect(resolved.mode).toBe("fork");
		if (resolved.mode !== "fork") return;
		expect(path.dirname(resolved.sessionFile)).toBe(path.join(dir, path.basename(file, ".jsonl"), "forks"));
		// The hijack guard: the fork is NOT a sibling of the parent.
		expect(path.dirname(resolved.sessionFile)).not.toBe(dir);
	});

	test("writes the fork to disk with the parent's conversation and lineage", () => {
		const { file, dir } = makeParentSession();
		const parent = SessionManager.open(file, dir);
		const resolved = resolveSubtaskSession({ getSessionFile: () => file, getLeafId: () => parent.getLeafId() });

		expect(resolved.mode).toBe("fork");
		if (resolved.mode !== "fork") return;
		// The forks/ directory did not exist a moment ago.
		expect(fs.existsSync(resolved.sessionFile)).toBe(true);

		const entries = fs
			.readFileSync(resolved.sessionFile, "utf-8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line));
		const header = entries.find((e) => e.type === "session");
		expect(header.parentSession).toBe(file);
		expect(JSON.stringify(entries)).toContain("hello from parent");
	});

	test("keeps each fork in its own file across repeated resolutions", () => {
		const { file, dir } = makeParentSession();
		const parent = SessionManager.open(file, dir);
		const source = { getSessionFile: () => file, getLeafId: () => parent.getLeafId() };
		const first = resolveSubtaskSession(source);
		const second = resolveSubtaskSession(source);
		expect(first.mode === "fork" && second.mode === "fork").toBe(true);
		if (first.mode !== "fork" || second.mode !== "fork") return;
		expect(first.sessionFile).not.toBe(second.sessionFile);
	});
});

describe("subtask command registration", () => {
	function captureCommand(): { description: string; handler: (args: string, ctx: any) => Promise<void> } {
		let captured: any;
		registerSubtaskCommand({
			registerCommand: (name: string, config: any) => {
				expect(name).toBe("subtask");
				captured = config;
			},
		} as any);
		return captured;
	}

	test("registers a user-fired command whose description promises a result back here", () => {
		const command = captureCommand();
		expect(command.description).toContain("Fork this conversation");
		expect(command.description).toContain("blank start");
		expect(command.description).toContain("returns here");
	});

	test("warns on an empty task without touching the session", async () => {
		const command = captureCommand();
		const said: string[] = [];
		await command.handler("   ", {
			ui: { notify: (m: string) => said.push(m) },
			sessionManager: {
				getSessionFile: () => {
					throw new Error("empty task must not reach the session");
				},
			},
		});
		expect(said).toEqual(["Usage: /subtask <task>"]);
	});

	test("reports the refusal reason instead of dispatching when a conversation's file is gone", async () => {
		const command = captureCommand();
		const said: string[] = [];
		const missing = path.join(makeTmpDir("subtask-refused-"), "gone.jsonl");
		await command.handler("do the thing", {
			ui: { notify: (m: string) => said.push(m) },
			sessionManager: { getSessionFile: () => missing, getLeafId: () => "leaf-1" },
		});
		expect(said).toHaveLength(1);
		expect(said[0]).toContain("not saved to disk");
	});
});

describe("subtask child session args", () => {
	test("resumes the fork instead of starting a blank session", () => {
		expect(subtaskSessionArgs("/tmp/fork.jsonl")).toEqual(["--session", "/tmp/fork.jsonl"]);
	});

	test("falls back to --no-session when no fork is supplied", () => {
		expect(subtaskSessionArgs()).toEqual(["--no-session"]);
	});
});
