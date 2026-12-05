import { describe, expect, it } from "bun:test";
import { dcgInput } from "./dcg-input.ts";

describe("dcgInput — unwraps rtk so dcg sees the real command", () => {
  it("passes non-rtk commands through unchanged", () => {
    expect(dcgInput("git push --force")).toBe("git push --force");
    expect(dcgInput("sudo git reset --hard")).toBe("sudo git reset --hard");
    expect(dcgInput("echo rtk git push")).toBe("echo rtk git push");
  });

  it("expands rtk proxy and executor argv forms", () => {
    expect(dcgInput("rtk git push --force")).toBe("git push --force");
    expect(dcgInput("rtk gh pr merge 5")).toBe("gh pr merge 5");
    expect(dcgInput("rtk bypass git reset --hard")).toBe("git reset --hard");
    expect(dcgInput("rtk err chmod -R 777 /tmp/x")).toBe("chmod -R 777 /tmp/x");
    expect(dcgInput("sudo rtk git push -f")).toBe("git push -f");
    expect(dcgInput("rtk -v git clean -fd")).toBe("git clean -fd");
  });

  it("expands rtk -c/--command/--shell payloads to their script text", () => {
    expect(dcgInput(`rtk run -c "git push --force"`)).toBe("git push --force");
    expect(dcgInput(`rtk run --command="git reset --hard"`)).toBe("git reset --hard");
    expect(dcgInput(`rtk err --shell bash "chmod -R 777 /tmp/x"`)).toBe("chmod -R 777 /tmp/x");
  });

  it("expands nested rtk inside an rtk shell payload", () => {
    expect(dcgInput(`rtk run -c 'rtk git push --force'`)).toBe("git push --force");
    expect(dcgInput(`rtk run -c 'rtk run -c "git reset --hard"'`)).toBe("git reset --hard");
    // A substitution executes its command even inside quotes, so the
    // inner rtk is unwrapped and appended as its own segment for dcg.
    expect(dcgInput(`rtk err --shell bash 'echo $(rtk git push --force)'`)).toBe(
      "echo $(rtk git push --force) ; git push --force"
    );
    // A payload script may hold several commands. Re-tokenizing the whole
    // payload as one word list turned its `;` into an argument and hid
    // every command after the first from dcg. The commands are wrapped in
    // a brace group that closes on its own line, so a redirect on the
    // outer command still scopes the whole script, and a trailing
    // `# comment` cannot comment out the group close. Inside the group the
    // markers join exactly as they do at the top level.
    expect(dcgInput(`rtk run -c 'rtk echo one ; rtk git push --force'`)).toBe(
      "{\necho one ; git push --force\n}"
    );
    expect(dcgInput(`rtk err --shell bash 'rtk echo one ; rtk echo two'`)).toBe(
      "{\necho one ; echo two\n}"
    );
    expect(dcgInput(`rtk run -c 'rtk echo one ; rtk echo two' > /tmp/log`)).toBe(
      "{\necho one ; echo two\n} > /tmp/log"
    );
    // A part after a newline-terminated comment still joins safely: the
    // tokenizer strips the comment, and the group closes on its own line.
    expect(dcgInput(`rtk run -c 'echo hi # note
git push --force'`)).toBe(
      "{\necho hi ; git push --force\n}"
    );
    // A process substitution inside the payload is one word, so the
    // arguments after it stay in the same command.
    expect(dcgInput(`rtk run -c 'cat <(printf x) file'`)).toBe(
      "cat <(printf x) file"
    );
    // The payload's own redirections survive the rebuild, not just the
    // outer segment's.
    expect(dcgInput(`rtk run -c 'rtk echo ok 2>/tmp/e' > /tmp/log`)).toBe(
      "echo ok > /tmp/log 2>/tmp/e"
    );
    expect(dcgInput(`rtk run -c 'rtk echo ok > "$(git push --force)"'`)).toBe(
      'echo ok > "$(git push --force)"'
    );
  });

  it("keeps shell-valid syntax around subshell markers and redirects", () => {
    // `;` next to a `(`/`)` marker is invalid shell; markers hug neighbours.
    expect(dcgInput("(rtk echo ok)")).toBe("( echo ok )");
    expect(dcgInput("(sudo rtk echo ok) && echo done")).toBe("( echo ok ) && echo done");
    // A process substitution is one word, like `$(…)`: the space inside it
    // does not split the segment, and its inner command is appended as its
    // own segment for dcg.
    expect(dcgInput("cat <(rtk echo ok)")).toBe("cat <(rtk echo ok) ; echo ok");
    expect(dcgInput("rtk git diff > >(rtk grep x)")).toBe("git diff > >(rtk grep x) ; grep x");
    // Tokenizing drops redirections; the segment's own tail is re-appended.
    expect(dcgInput("rtk git push --force > /tmp/log 2>&1")).toBe(
      "git push --force > /tmp/log 2>&1"
    );
    expect(dcgInput("rtk git commit -m x <<'EOF'\nbody\nEOF")).toBe(
      "git commit -m x <<'EOF'"
    );
    // A here-document fed to an rtk-wrapped shell is that shell's program:
    // the consumer is `bash`, so the body stays visible to dcg.
    expect(dcgInput("rtk bypass bash <<'EOF'\ngit push --force\nEOF")).toBe(
      "bash <<'EOF' ; git push --force"
    );
    expect(dcgInput("rtk run bash <<'EOF'\ngit push --force\nEOF")).toBe(
      "bash <<'EOF' ; git push --force"
    );
    // A body fed to a non-interpreter is data, dropped like any other
    // rewrite's heredoc body.
    expect(dcgInput("rtk bypass cat <<'EOF'\nhello\nEOF")).toBe("cat <<'EOF'");
  });

  it("keeps live expansions live instead of single-quoting them", () => {
    // shellQuote would emit '$(id -u)' — a literal dcg never recurses into.
    expect(dcgInput(`rtk git commit -m "$(id -u)"`)).toBe(`git commit -m "$(id -u)"`);
    // Backquotes stay live inside double quotes too.
    expect(dcgInput('rtk git commit -m "`id -u`"')).toBe('git commit -m "`id -u`"');
    // An rtk inside a substitution still executes, so it is appended too.
    expect(dcgInput("echo $(rtk git push --force)")).toBe(
      "echo $(rtk git push --force) ; git push --force"
    );
    // Special parameters expand too — they must not be single-quoted into
    // literals dcg would read as data.
    expect(dcgInput('rtk git push "$@"')).toBe('git push "$@"');
    expect(dcgInput("rtk git push $?")).toBe('git push "$?"');
    expect(dcgInput('rtk git commit -m "${x:-a > b}"')).toBe('git commit -m "${x:-a > b}"');
    // A substitution body is copied byte for byte. Escaping it changes the
    // nested command: bash runs `printf "%s" x` here and prints `x`; the
    // escaped form dcg used to receive prints `"x"`.
    expect(dcgInput('rtk echo $(printf "%s" x)')).toBe('echo "$(printf "%s" x)"');
    expect(dcgInput("rtk echo $(printf 'a b')")).toBe(`echo "$(printf 'a b')"`);
    expect(dcgInput('rtk echo pre$(printf "%s" x)post')).toBe('echo "pre$(printf "%s" x)post"');
  });

  it("keeps other segments verbatim and their real separators", () => {
    // A pipe/and/or must survive the rewrite: flattening `|` to `;` turns
    // `git status | sh` into `git status ; sh`, which dcg allows.
    expect(dcgInput("rtk git status | sh")).toBe("git status | sh");
    expect(dcgInput("rtk echo a\\ 2>out")).toBe("echo 'a 2' >out");
    expect(dcgInput("rtk git status | (sh)")).toBe("git status | ( sh )");
    expect(dcgInput("rtk git push -f && echo done")).toBe("git push -f && echo done");
    expect(dcgInput("rtk git push -f || echo done")).toBe("git push -f || echo done");
    // `rtk --help` expands to nothing and passes through; dcg matches no rule on it.
    expect(dcgInput("rtk --help")).toBe("rtk --help");
    // Quoted argv without --shell is a program name with spaces, not a
    // shell command — dcg must not see it as one either.
    expect(dcgInput(`rtk err "git push --force"`)).toBe(`'git push --force'`);
  });
});
