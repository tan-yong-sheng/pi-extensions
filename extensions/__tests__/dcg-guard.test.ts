import { describe, expect, it } from "bun:test";
import { dcgInput, isDcgSegmentFailure } from "../dcg-guard.ts";

describe("isDcgSegmentFailure — tells a parse failure from a real deny", () => {
  it("matches both PowerShell misread phrasings dcg emits", () => {
    expect(
      isDcgSegmentFailure(
        "A visible PowerShell alias script has syntax that dcg cannot safely segment"
      )
    ).toBe(true);
    expect(
      isDcgSegmentFailure(
        "A visible PowerShell executable block has syntax that dcg cannot safely segment"
      )
    ).toBe(true);
  });

  it("does not match a real destructive-command deny", () => {
    expect(
      isDcgSegmentFailure(
        "rm -rf on root or home paths is EXTREMELY DANGEROUS. This command will NOT be executed."
      )
    ).toBe(false);
    expect(isDcgSegmentFailure("Merging PRs requires human approval")).toBe(false);
    expect(isDcgSegmentFailure("Blocked by dcg (destructive command).")).toBe(false);
  });

  it("is case-insensitive", () => {
    expect(isDcgSegmentFailure("dcg CANNOT SAFELY SEGMENT this line")).toBe(true);
  });
});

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
    // A process substitution inside the payload stays valid shell.
    expect(dcgInput(`rtk run -c 'cat <(printf x) file'`)).toBe(
      "{\ncat <( printf x) ; file\n}"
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
    expect(dcgInput("(sudo rtk echo ok) && echo done")).toBe("( echo ok ) ; echo done");
    // Process substitutions mark the same way: `<(`/`>(` is one token, so
    // the paren hugs the operator — a space makes bash reject the line.
    expect(dcgInput("cat <(rtk echo ok)")).toBe("cat <( echo ok)");
    expect(dcgInput("rtk git diff > >(rtk grep x)")).toBe("git diff > >( grep x)");
    // Tokenizing drops redirections; the segment's own tail is re-appended.
    expect(dcgInput("rtk git push --force > /tmp/log 2>&1")).toBe(
      "git push --force > /tmp/log 2>&1"
    );
    expect(dcgInput("rtk git commit -m x <<'EOF'\nbody\nEOF")).toBe(
      "git commit -m x <<'EOF'"
    );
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

  it("keeps other segments verbatim and joins with ;", () => {
    expect(dcgInput("rtk git push -f && echo done")).toBe("git push -f ; echo done");
    // `rtk --help` expands to nothing and passes through; dcg matches no rule on it.
    expect(dcgInput("rtk --help")).toBe("rtk --help");
    // Quoted argv without --shell is a program name with spaces, not a
    // shell command — dcg must not see it as one either.
    expect(dcgInput(`rtk err "git push --force"`)).toBe(`'git push --force'`);
  });
});
