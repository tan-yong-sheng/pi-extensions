import { describe, expect, it } from "bun:test";
import { ciWaitSteer, isForegroundWait, sleepSeconds } from "../sleep-guard.ts";

/** Whether the guard blocks, at the default 2s threshold. */
const blocks = (cmd: string) => isForegroundWait(cmd);

describe("sleepSeconds — literal duration parsing", () => {
  it("reads bare seconds and decimal seconds", () => {
    expect(sleepSeconds("30")).toBe(30);
    expect(sleepSeconds("2.5")).toBe(2.5);
  });
  it("reads each unit, and compounds them", () => {
    expect(sleepSeconds("1s")).toBe(1);
    expect(sleepSeconds("1m")).toBe(60);
    expect(sleepSeconds("1h")).toBe(3600);
    expect(sleepSeconds("1d")).toBe(86400);
    expect(sleepSeconds("1m30s")).toBe(90);
    // A trailing bare number is seconds, the way GNU sleep reads it.
    expect(sleepSeconds("1m30")).toBe(90);
    expect(sleepSeconds("1h2m3s")).toBe(3723);
  });
  it("reads infinity as unbounded", () => {
    expect(sleepSeconds("inf")).toBe(Infinity);
    expect(sleepSeconds("infinity")).toBe(Infinity);
  });
  it("returns 0 for anything that is not a literal", () => {
    // Each of these is a documented miss of the token rule: the guard stays out
    // of the way rather than guessing at a shell it cannot parse.
    expect(sleepSeconds("$N")).toBe(0);
    expect(sleepSeconds("5x")).toBe(0);
    expect(sleepSeconds("30sx")).toBe(0);
    expect(sleepSeconds("")).toBe(0);
  });
});

describe("isForegroundWait — blocks a foreground wait", () => {
  it("blocks a bare sleep at or above the threshold", () => {
    expect(blocks("sleep 2")).toBe(true);
    expect(blocks("sleep 30")).toBe(true);
    expect(blocks("sleep 1m")).toBe(true);
    expect(blocks("sleep infinity")).toBe(true);
  });
  it("blocks wherever the sleep sits in the line", () => {
    expect(blocks("echo start; sleep 5; echo done")).toBe(true);
    expect(blocks("sleep 5 && echo done")).toBe(true);
    expect(blocks("sleep 5 | cat")).toBe(true);
    expect(blocks("sleep 5 > /dev/null")).toBe(true);
    // The line that opens a heredoc is kept, since a command can follow the <<.
    expect(blocks("cat <<EOF; sleep 9")).toBe(true);
  });
  it("blocks a multi-line command", () => {
    expect(blocks("echo a\nsleep 10\necho b")).toBe(true);
  });
  it("blocks a sleep that is only reached conditionally", () => {
    // The rule is syntactic; it cannot know the branch is not taken. Erring
    // toward blocking costs a rephrase, missing a poll loop costs minutes.
    expect(blocks("if [ -f x ]; then sleep 30; fi")).toBe(true);
  });
});

describe("isForegroundWait — stays out of the way", () => {
  it("allows a sleep below the threshold", () => {
    expect(blocks("sleep 1")).toBe(false);
    expect(blocks("sleep 0.5")).toBe(false);
    expect(blocks("sleep 1.5")).toBe(false);
  });
  it("allows a directly backgrounded sleep", () => {
    expect(blocks("sleep 30 &")).toBe(false);
    expect(blocks("sleep 30 & echo hi")).toBe(false);
  });
  it("allows text that merely contains the word sleep", () => {
    expect(blocks("echo sleeping")).toBe(false);
    expect(blocks("rg sleep src/")).toBe(false);
  });
  it("ignores a quoted sleep", () => {
    expect(blocks('echo "sleep 30"')).toBe(false);
    expect(blocks("echo 'sleep 30'")).toBe(false);
    expect(blocks("bash -c 'sleep 30'")).toBe(false);
  });
  it("ignores a commented sleep", () => {
    expect(blocks("# sleep 30")).toBe(false);
    expect(blocks("echo hi # sleep 30")).toBe(false);
  });
  it("ignores a sleep inside a heredoc body", () => {
    expect(blocks("cat <<EOF\nsleep 30\nEOF")).toBe(false);
    expect(blocks("cat <<-EOF\n\tsleep 30\n\tEOF")).toBe(false);
  });
  it("ignores a non-literal duration", () => {
    expect(blocks("sleep $DELAY")).toBe(false);
    expect(blocks('sleep "30"')).toBe(false);
  });
});

describe("isForegroundWait — the threshold is the off switch", () => {
  it("never blocks when the threshold is 0", () => {
    expect(isForegroundWait("sleep 30", 0)).toBe(false);
    expect(isForegroundWait("sleep 9999", -1)).toBe(false);
  });
  it("raises the threshold when asked", () => {
    expect(isForegroundWait("sleep 30", 60)).toBe(false);
    expect(isForegroundWait("sleep 90", 60)).toBe(true);
  });
});

// Known over-blocks, kept as executable documentation rather than prose: these
// are wrong, they are the price of a token rule, and pinning them here means a
// future fix has to delete a test and say so.
describe("isForegroundWait — known over-blocks", () => {
  it("blocks a backgrounded group", () => {
    expect(blocks("(sleep 30; echo done) &")).toBe(true);
  });
  it("blocks a backgrounded sleep with a redirection before the &", () => {
    expect(blocks("sleep 30 > /dev/null &")).toBe(true);
  });
  it("blocks a sleep passed to timeout", () => {
    expect(blocks("timeout 5 sleep 30")).toBe(true);
  });
});

describe("ciWaitSteer — points a CI sleep-poll at a door", () => {
  it("steers the traced CI-poll shapes", () => {
    for (const cmd of [
      "sleep 60 && gh pr checks 12",
      "sleep 5 && gh pr view --json mergeStateStatus",
      "sleep 60; gh run watch 12345",
      "sleep 30 && gh api graphql -f query='...'",
      "sleep 60 && gh api repos/o/r/commits/abc/check-runs",
    ]) {
      expect(ciWaitSteer(cmd)).not.toBeNull();
    }
  });
  it("names the background-watcher door", () => {
    const reason = ciWaitSteer("sleep 60 && gh pr checks 12")!;
    expect(reason).toContain("gh pr checks --watch");
    expect(reason).toContain("bg_task");
  });
  it("stays quiet for a non-CI sleep", () => {
    expect(ciWaitSteer("sleep 30 && npm test")).toBeNull();
    expect(ciWaitSteer("sleep 30")).toBeNull();
    // A gh command that is not a CI poll does not trigger the steer.
    expect(ciWaitSteer("sleep 30 && gh pr create --fill")).toBeNull();
  });
});
