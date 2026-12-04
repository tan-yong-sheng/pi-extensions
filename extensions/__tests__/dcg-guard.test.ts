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
    expect(dcgInput(`rtk err --shell bash 'echo $(rtk git push --force)'`)).toBe(
      "echo $(rtk git push --force)"
    );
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
