import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registerSubtaskCommand, resolveForkSubtaskSession, subtaskSessionArgs } from "./subagent.ts";

// SCOPE — these tests pin the two things a `/subtask` fork can silently get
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
// as far as its guards — a fake `pi` captures the registration, and both
// refusal branches return before any dispatch.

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

describe("subtask fork resolution", () => {
	test("refuses when the session has not been persisted yet", () => {
		const resolved = resolveForkSubtaskSession({
			getSessionFile: () => undefined,
			getLeafId: () => "leaf-1",
		});
		expect(resolved.ok).toBe(false);
		if (resolved.ok) return;
		expect(resolved.reason).toContain("persist");
	});

	test("refuses when the session has no leaf to fork from", () => {
		// A real file on purpose: with a missing path the disk guard below would
		// answer instead, and this test would still pass with the leaf guard
		// deleted.
		const { file } = makeParentSession();
		const resolved = resolveForkSubtaskSession({
			getSessionFile: () => file,
			getLeafId: () => null,
		});
		expect(resolved.ok).toBe(false);
		if (resolved.ok) return;
		expect(resolved.reason.toLowerCase()).toContain("no conversation");
		expect(resolved.reason.toLowerCase()).toContain("nothing to fork");
	});

	test("refuses a session file that is not on disk, naming the real cause", () => {
		const resolved = resolveForkSubtaskSession({
			getSessionFile: () => path.join(makeTmpDir("subtask-missing-"), "never-written.jsonl"),
			getLeafId: () => "leaf-1",
		});
		expect(resolved.ok).toBe(false);
		if (resolved.ok) return;
		// Not the SDK's "Entry <leaf> not found", which names the wrong problem.
		expect(resolved.reason).toContain("saved to disk");
		expect(resolved.reason).not.toContain("Entry");
	});

	test("nests the fork under a per-parent forks/ dir so `pi -c` cannot pick it up", () => {
		const { file, dir } = makeParentSession();
		const parent = SessionManager.open(file, dir);
		const resolved = resolveForkSubtaskSession({ getSessionFile: () => file, getLeafId: () => parent.getLeafId() });

		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(path.dirname(resolved.sessionFile)).toBe(path.join(dir, path.basename(file, ".jsonl"), "forks"));
		// The hijack guard: the fork is NOT a sibling of the parent.
		expect(path.dirname(resolved.sessionFile)).not.toBe(dir);
	});

	test("writes the fork to disk with the parent's conversation and lineage", () => {
		const { file, dir } = makeParentSession();
		const parent = SessionManager.open(file, dir);
		const resolved = resolveForkSubtaskSession({ getSessionFile: () => file, getLeafId: () => parent.getLeafId() });

		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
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
		const first = resolveForkSubtaskSession(source);
		const second = resolveForkSubtaskSession(source);
		expect(first.ok && second.ok).toBe(true);
		if (!first.ok || !second.ok) return;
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

	test("reports the refusal reason instead of dispatching when there is nothing to fork", async () => {
		const command = captureCommand();
		const said: string[] = [];
		await command.handler("do the thing", {
			ui: { notify: (m: string) => said.push(m) },
			sessionManager: { getSessionFile: () => undefined, getLeafId: () => null },
		});
		expect(said).toHaveLength(1);
		expect(said[0]).toContain("not persisted");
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
