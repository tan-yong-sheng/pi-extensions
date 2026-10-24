import { describe, expect, test } from "bun:test";
import { splitSegments, splitTokens, stripShellComment } from "./shell-tokenize.ts";

describe("splitSegments", () => {
	test("splits on &&, ;, |, and newlines", () => {
		expect(splitSegments("cd /x && git commit -m hi\ngit status")).toEqual([
			"cd /x",
			"git commit -m hi",
			"git status",
		]);
		expect(splitSegments("true || git commit -m hi; echo done")).toEqual([
			"true",
			"git commit -m hi",
			"echo done",
		]);
	});

	test("splits subshell and brace-group contents into segments", () => {
		expect(splitSegments("(git commit -m hi)")).toContain("git commit -m hi");
		expect(splitSegments("{ git commit -m hi; }")).toContain("git commit -m hi");
	});

	test("marks subshell boundaries so scanners can scope state", () => {
		expect(splitSegments("(cd /x && git commit)")).toContain("(");
		expect(splitSegments("{ git commit; }")).not.toContain("{");
	});

	test("does not split inside quotes (but still sees inner commands)", () => {
		expect(splitSegments('git commit -m "a && b"')).toHaveLength(1);
		expect(splitSegments('echo "$(git commit -m hi)"')).toHaveLength(1);
	});

	test("splits command substitution boundaries", () => {
		// $(...) inner text becomes its own segment; the outer fragment is inert.
		expect(splitSegments("echo $(git commit -m hi)")).toContain("git commit -m hi");
	});

	test("keeps a redirection's & and | inside the segment", () => {
		// Here `&` and `|` belong to the redirection, not to the command
		// list. Cutting at them split `2>&1` in half and left a `2>` for
		// the git scanners to read as an argument.
		expect(splitSegments("git switch feat 2>&1")).toEqual(["git switch feat 2>&1"]);
		expect(splitSegments("git switch feat 2>&1 && git status")).toEqual([
			"git switch feat 2>&1",
			"git status",
		]);
		expect(splitSegments("git switch feat &> out.txt")).toEqual(["git switch feat &> out.txt"]);
		expect(splitSegments("git switch feat &>> out.txt")).toEqual(["git switch feat &>> out.txt"]);
		expect(splitSegments("git switch feat >| out.txt")).toEqual(["git switch feat >| out.txt"]);
		expect(splitSegments("git switch feat >&2")).toEqual(["git switch feat >&2"]);
	});

	test("still splits on a separator that stands alone", () => {
		expect(splitSegments("git switch feat & git status")).toEqual(["git switch feat", "git status"]);
		expect(splitSegments("git switch feat | tee log")).toEqual(["git switch feat", "tee log"]);
	});
});

describe("splitTokens", () => {
	test("respects quotes and backslash escapes", () => {
		expect(splitTokens(`git commit -m "hello world"`)).toEqual(["git", "commit", "-m", "hello world"]);
		expect(splitTokens("git commit -m hello\\ world")).toEqual(["git", "commit", "-m", "hello world"]);
	});

	test("drops a redirection and the file it redirects to", () => {
		// The file is not a git argument. Read as one it made a branch
		// switch look like a two-path file restore, and the move went unseen.
		expect(splitTokens("git checkout feat > out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat >out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat >> out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat 2> err.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat 2>&1")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat &> out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat &>> out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat >| out.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat <<< word")).toEqual(["git", "checkout", "feat"]);
	});

	test("keeps the branch when the redirect comes first", () => {
		expect(splitTokens("git checkout > out.txt feat")).toEqual(["git", "checkout", "feat"]);
	});

	test("drops the file descriptor number with the redirection", () => {
		// `2` is an IO_NUMBER: git never sees it.
		expect(splitTokens("git checkout feat 2> err.txt")).toEqual(["git", "checkout", "feat"]);
		expect(splitTokens("git checkout feat 2>&1")).toEqual(["git", "checkout", "feat"]);
		// A quoted number is an argument and stays: it checks out branch 2.
		expect(splitTokens('git checkout "2">err.txt')).toEqual(["git", "checkout", "2"]);
		// A number that stands alone is an argument too.
		expect(splitTokens("git checkout 2 > err.txt")).toEqual(["git", "checkout", "2"]);
	});

	test("keeps a quoted or escaped > literal", () => {
		// A quoted `>` is part of the argument, not a redirection.
		expect(splitTokens('git checkout "feat>x"')).toEqual(["git", "checkout", "feat>x"]);
		expect(splitTokens("git checkout feat\\>x")).toEqual(["git", "checkout", "feat>x"]);
	});

	test("keeps an argument that follows a descriptor redirect", () => {
		// `>&2` redirects to a descriptor; `out.txt` stays an argument.
		expect(splitTokens("git checkout feat >&2 out.txt")).toEqual(["git", "checkout", "feat", "out.txt"]);
	});
});

describe("stripShellComment", () => {
	test("strips a comment that starts a word", () => {
		expect(stripShellComment("git checkout feat # a note")).toBe("git checkout feat");
		expect(stripShellComment("# git checkout feat")).toBe("");
	});

	test("keeps a # inside a word or in quotes", () => {
		expect(stripShellComment("git checkout feat#notacomment")).toBe("git checkout feat#notacomment");
		expect(stripShellComment('git checkout "feat # x"')).toBe('git checkout "feat # x"');
	});
});
