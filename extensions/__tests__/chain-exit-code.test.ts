import { describe, expect, it } from "bun:test";
import { chainExitNote } from "../chain-exit-code.ts";

describe("chainExitNote — names the segment that set the exit code", () => {
  it("flags the trace-mined false-git-failure shape", () => {
    const note = chainExitNote(
      "git status --short | head; git log --oneline -5; ls docs/design-plans 2>/dev/null"
    );
    expect(note).not.toBeNull();
    expect(note).toContain("LAST segment");
    expect(note).toContain("ls docs/design-plans");
  });

  it("stays quiet for a single command", () => {
    expect(chainExitNote("git status")).toBeNull();
  });

  it("stays quiet when the last segment is git/gh", () => {
    expect(chainExitNote("npm test; git status")).toBeNull();
    expect(chainExitNote("git add .; git commit -m x")).toBeNull();
  });

  it("stays quiet when no earlier segment is git/gh", () => {
    expect(chainExitNote("npm run build; npm test")).toBeNull();
  });

  it("stays quiet when the last segment is a pipe filter", () => {
    // `git log | head` splits into ["git log", "head"]; `head` is a filter, not
    // a separate step, so this must not look like a chain exit-code problem.
    expect(chainExitNote("git log --oneline | head -5")).toBeNull();
    expect(chainExitNote("git push 2>&1 | tail -5")).toBeNull();
    expect(chainExitNote("git diff | grep foo | tail -3")).toBeNull();
  });

  it("flags a non-git last step after git, e.g. a test runner", () => {
    const note = chainExitNote("git status --short; npm test");
    expect(note).not.toBeNull();
    expect(note).toContain("npm test");
  });

  it("truncates a very long last segment", () => {
    const long = `git status; ${"x".repeat(120)}`;
    const note = chainExitNote(long);
    expect(note).not.toBeNull();
    expect(note).toContain("...");
    // The 120-char segment is cut to 80, so the full run of x's never appears.
    expect(note).not.toContain("x".repeat(120));
  });
});
