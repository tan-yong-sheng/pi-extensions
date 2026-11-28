import { describe, expect, it } from "bun:test";
import { failingLefthookJobs, truncatedByTail } from "../git-push-annotations.ts";

describe("truncatedByTail — detects a push piped through tail/head", () => {
  it("matches the common `2>&1 | tail -N` form", () => {
    expect(truncatedByTail("git push -u upstream feat/x 2>&1 | tail -5")).toBe(true);
    expect(truncatedByTail("git push origin main | head -20")).toBe(true);
  });
  it("does not match an unpiped push", () => {
    expect(truncatedByTail("git push origin main")).toBe(false);
    expect(truncatedByTail("git push --force-with-lease")).toBe(false);
  });
  it("does not match a non-push command that pipes to tail", () => {
    expect(truncatedByTail("git log --oneline | tail -5")).toBe(false);
    expect(truncatedByTail("echo hi | tail -1")).toBe(false);
  });
});

describe("failingLefthookJobs — reads the lefthook summary", () => {
  // Shape captured from lefthook v2.2.2 (`lefthook run pre-push`): ANSI codes,
  // a `┃ <name> ❯` header per job, `exit status 1` under a failure, then a
  // summary with ✔️ for pass and 🥊 for fail.
  const output = [
    "\x1b[38;2;56;56;56m\x1b[m",
    "\x1b[1m┃  betterleaks ❯\x1b[m",
    "Secrets detected in the working tree",
    "",
    "exit status 1",
    "\x1b[1m┃  validate ❯\x1b[m",
    "typecheck failed with error TS2304",
    "",
    "exit status 1",
    "  ────────────────────────────────────",
    "summary: (done in 0.03 seconds)",
    "🥊 betterleaks (0.01 seconds)",
    "🥊 validate (0.01 seconds)",
  ].join("\n");

  it("names every job the summary marked failed", () => {
    expect(failingLefthookJobs(output).sort()).toEqual(["betterleaks", "validate"]);
  });

  it("ignores passed jobs", () => {
    const mixed = output.replace("🥊 betterleaks", "✔️ betterleaks");
    expect(failingLefthookJobs(mixed)).toEqual(["validate"]);
  });

  it("returns nothing when no job failed", () => {
    const clean = output.replace(/🥊/g, "✔️");
    expect(failingLefthookJobs(clean)).toEqual([]);
  });

  it("still reads the older ✗ marker", () => {
    expect(failingLefthookJobs("summary:\n✗ validate (0.02 seconds)")).toEqual(["validate"]);
  });
});
