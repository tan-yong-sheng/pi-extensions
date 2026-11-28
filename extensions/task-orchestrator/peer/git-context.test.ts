import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitContext } from "./git-context.ts";

function repository(label = "x"): string {
	const dir = mkdtempSync(join(tmpdir(), "peer-git-"));
	const run = (args: string[]) =>
		execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "ignore" });
	run(["init", "-q"]);
	// The label makes two fixtures' commits distinct: identical commits in the same
	// second would share a hash and make the GIT_DIR assertions vacuous.
	run([
		"-c",
		"user.email=t@t",
		"-c",
		"user.name=t",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		label,
	]);
	return dir;
}

function scrubbed(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_")) delete env[key];
	}
	return env;
}

describe("createGitContext", () => {
	test("names the worktree, the branch and the head of a peer cwd", () => {
		const dir = repository();
		try {
			const context = createGitContext()(dir);
			expect(context?.worktree).toBe(dir);
			expect(context).not.toBeNull();
			expect(context?.head).toMatch(/^[0-9a-f]{40}$/);
			expect(context?.branch === null || typeof context?.branch === "string").toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a directory outside a repository has no context", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-plain-"));
		try {
			expect(createGitContext()(dir)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// A Pi session started from a git hook or a script inherits GIT_DIR, and git
	// honours it over cwd for the refs it reads. Without the scrubbed child
	// environment every peer would report one repository's head and branch — the
	// leak this test pins.
	test("an inherited GIT_DIR does not hijack the probe", () => {
		const dir = repository("one");
		const other = repository("two");
		const headOf = (cwd: string) =>
			execFileSync("git", ["rev-parse", "HEAD"], {
				cwd,
				encoding: "utf8",
				env: scrubbed(),
			}).trim();
		const saved = process.env.GIT_DIR;
		process.env.GIT_DIR = join(other, ".git");
		try {
			const context = createGitContext()(dir);
			expect(context?.worktree).toBe(dir);
			expect(context?.head).toBe(headOf(dir));
			expect(context?.head).not.toBe(headOf(other));
		} finally {
			if (saved === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = saved;
			rmSync(dir, { recursive: true, force: true });
			rmSync(other, { recursive: true, force: true });
		}
	});
});