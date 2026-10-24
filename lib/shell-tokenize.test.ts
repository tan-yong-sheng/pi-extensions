import { describe, expect, test } from "bun:test";
import { extractInnerCommands, splitSegments, splitTokens } from "./shell-tokenize.ts";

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

	test("keeps a command substitution inside its segment", () => {
		// The substitution is one unit: the parentheses inside it do not
		// open or close a subshell, and the space inside it does not end
		// the segment. The inner command is found by the guards through
		// extractInnerCommands.
		expect(splitSegments("echo $(git commit -m hi)")).toEqual(["echo $(git commit -m hi)"]);
		expect(splitSegments("echo $(git commit -m hi)")).toHaveLength(1);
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

describe("splitSegments — comments, escapes, and here-documents", () => {
	test("a comment hides the rest of the line", () => {
		// A `#` at the start of a word begins a comment. The text after it
		// is not a command, and a separator inside it is not a separator:
		// reading the comment as a command invented a move.
		expect(splitSegments("git switch main # && git switch feat")).toEqual(["git switch main"]);
		expect(splitSegments("echo ok # ; git switch feat")).toEqual(["echo ok"]);
		expect(splitSegments("# git switch feat")).toEqual([]);
	});

	test("keeps a # inside a word or in quotes", () => {
		expect(splitSegments("git checkout feat#notacomment")).toEqual(["git checkout feat#notacomment"]);
		expect(splitSegments('git checkout "feat # x"')).toEqual(['git checkout "feat # x"']);
	});

	test("an escaped separator is part of the word", () => {
		// `\;` is a semicolon in a word, not a separator between commands.
		expect(splitSegments("echo \\; git switch feat")).toEqual(["echo \\; git switch feat"]);
	});

	test("an escaped quote does not close a double-quoted span", () => {
		expect(splitSegments('echo "x\\"; git switch feat"')).toEqual(['echo "x\\"; git switch feat"']);
	});

	test("a backslash before a newline joins the lines", () => {
		// The shell runs `git checkout feat`. Cutting it in two left the
		// checkout without a branch, and the move went unseen.
		expect(splitSegments("git checkout \\\nfeat")).toEqual(["git checkout feat"]);
	});

	test("a here-document body is text, not commands", () => {
		expect(splitSegments("cat <<'EOF'\ngit checkout main\nEOF")).toEqual(["cat <<'EOF'"]);
		expect(splitSegments("cat <<EOF\ngit checkout main\nEOF\ngit status")).toEqual([
			"cat <<EOF",
			"git status",
		]);
		expect(splitSegments("cat <<-EOF\n\tgit checkout main\n\tEOF")).toEqual(["cat <<-EOF"]);
	});

	test("an unquoted here-document body is expanded, so a substitution in it runs", () => {
		// The body is text, but the shell expands it, so the command inside
		// `$(...)` runs. The guards have to see it.
		expect(splitSegments("cat <<EOF\n$(git checkout main)\nEOF")).toEqual([
			"cat <<EOF",
			"git checkout main",
		]);
		// A quoted body is literal: the substitution does not run.
		expect(splitSegments("cat <<'EOF'\n$(git checkout main)\nEOF")).toEqual(["cat <<'EOF'"]);
	});

	test("a here-document ends at its delimiter, and only there", () => {
		// The delimiter must match the line exactly: ` EOF ` is body text.
		expect(splitSegments("cat <<EOF\nbody\n EOF \ngit checkout main\nEOF")).toEqual([
			"cat <<EOF",
		]);
		// A backslash quotes the character after it, so `<<\EOF` names EOF.
		expect(splitSegments("cat <<\\EOF\ngit status\nEOF\ngit checkout main")).toEqual([
			"cat <<\\EOF",
			"git checkout main",
		]);
		// An empty delimiter is valid: the body ends at the first empty line.
		expect(splitSegments("cat <<''\ngit checkout main\n\ngit status")).toEqual([
			"cat <<''",
			"git status",
		]);
	});

	test("a delimiter is the word with its quotes removed", () => {
		// Inside double quotes a backslash escapes `$`, so `<<"E\$"` names
		// the delimiter `E$` — and the body ends at the line `E$`. A
		// tokenizer that kept the backslash never found the end of the
		// body and swallowed the command that follows it.
		expect(splitSegments('cat <<"E\\$"\n$(git checkout main)\nE$\ngit checkout feat')).toEqual([
			'cat <<"E\\$"',
			"git checkout feat",
		]);
		// The same delimiter, quoted with single quotes: the body is
		// literal, so the substitution in it does not run.
		expect(splitSegments("cat <<'E$'\n$(git checkout main)\nE$\ngit checkout feat")).toEqual([
			"cat <<'E$'",
			"git checkout feat",
		]);
		// Unquoted, the backslash quotes the `$` and the body is expanded,
		// so the substitution in it runs.
		expect(splitSegments("cat <<E\\$\n$(git checkout main)\nE$\ngit checkout feat")).toEqual([
			"cat <<E\\$",
			"git checkout main",
			"git checkout feat",
		]);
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

	test("keeps a backslash before a non-special character in double quotes", () => {
		// POSIX gives the backslash that meaning only before $ ` " \ and a
		// newline; git allows backslashes in ref names.
		expect(splitTokens('git checkout "feat\\>x"')).toEqual(["git", "checkout", "feat\\>x"]);
	});

	test("keeps an argument that follows a descriptor redirect", () => {
		// `>&2` redirects to a descriptor; `out.txt` stays an argument.
		expect(splitTokens("git checkout feat >&2 out.txt")).toEqual(["git", "checkout", "feat", "out.txt"]);
	});

	test("keeps an escaped number as an argument", () => {
		// An escaped digit is an argument, not an IO_NUMBER: the shell
		// passes the branch named `2` to git.
		expect(splitTokens("git checkout \\2>err")).toEqual(["git", "checkout", "2"]);
	});

	test("keeps a substitution in a redirect target out of the arguments", () => {
		// The target is the file the substitution names; the branch after
		// it is the argument git receives.
		expect(splitTokens("git checkout >$(echo out) main")).toEqual(["git", "checkout", "main"]);
	});
});

describe("the shell's own rules for braces and escapes", () => {
	test("keeps a brace that stands inside a word", () => {
		// A brace is a reserved word only on its own. Git allows braces in
		// ref names, so `feature{variant}` is one branch name.
		expect(splitSegments("git switch feature{variant}")).toEqual([
			"git switch feature{variant}",
		]);
		expect(splitTokens("git switch feature{variant}")).toEqual([
			"git",
			"switch",
			"feature{variant}",
		]);
	});

	test("still splits a brace group", () => {
		expect(splitSegments("{ git switch feat; }")).toEqual(["git switch feat"]);
	});

	test("keeps a brace that opens a word", () => {
		// A brace is a reserved word only when it stands alone as a
		// token. `{variant}` is one word, so `git switch {variant}` is one
		// command with one branch name.
		expect(splitSegments("git switch {variant}")).toEqual([
			"git switch {variant}",
		]);
		expect(splitTokens("git switch {variant}")).toEqual([
			"git",
			"switch",
			"{variant}",
		]);
	});

	test("reads a comment inside a substitution as a comment", () => {
		// A `#` at the start of a word runs to the end of the line, so the
		// `)` in it is text and the substitution continues past it. The
		// command after the newline runs, so it has to be found.
		const seg = 'echo "$(echo x # )\ngit checkout feat)"';
		expect(extractInnerCommands(seg)).toEqual(["echo x # )\ngit checkout feat"]);
	});

	test("reads a single-quoted backslash as a literal", () => {
		// Inside single quotes a backslash is literal, so the quote after
		// it closes the span. The substitution is one unit and its inner
		// command is found.
		const seg = "git switch $(printf '%s' '\\'; git checkout feat)";
		expect(splitSegments(seg)).toEqual([seg]);
		expect(extractInnerCommands(seg)).toEqual(["printf '%s' '\\'; git checkout feat"]);
	});

	test("keeps a backslash that POSIX does not treat as an escape", () => {
		// Inside backticks a backslash escapes only `$`, a backtick and
		// `\`. `\;` stays escaped in the inner shell, so it does not
		// separate commands there.
		expect(extractInnerCommands("git switch `echo \\; git checkout feat`")).toEqual([
			"echo \\; git checkout feat",
		]);
	});
});
