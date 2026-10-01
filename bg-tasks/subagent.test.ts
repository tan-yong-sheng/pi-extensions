import { describe, expect, test } from "bun:test";
import { getResultOutput, isFailedResult, type SingleResult, type UsageStats } from "./subagent.ts";

// SCOPE — read this before trusting a coverage number.
//
// These tests pin the *classification contract* that the foreground abort path
// depends on. They do NOT exercise runSingleAgent: that spawns a real `pi`
// process and needs an AbortSignal that actually fires, and this repo has no
// mocking framework and no injectable spawn. Disabling the abort stamp in
// subagent.ts leaves every test here passing — verified, not assumed.
//
// So the stamp itself is guarded by reading, not by a test. What these tests
// do guard is that isFailedResult keeps treating an aborted result as a
// failure, which is the assumption the stamp relies on. If that predicate ever
// changes, this file is where it should fail first.

const USAGE: UsageStats = {
	input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
	cost: 0, contextTokens: 0, turns: 0,
};

/** A minimal well-formed result; the fields under test are exitCode and stopReason. */
const result = (over: Partial<SingleResult>): SingleResult => ({
	agent: "scout",
	agentSource: "user",
	task: "t",
	exitCode: 0,
	messages: [],
	stderr: "",
	usage: USAGE,
	...over,
});

describe("subagent result classification", () => {
  test("an aborted result is a failure, not a success", () => {
    // The contract the abort stamp depends on.
    expect(isFailedResult(result({ exitCode: 1, stopReason: "aborted" }))).toBe(true);
  });

  test("the un-stamped abort shape reads as success — this is why the stamp exists", () => {
    // A SIGTERM'd process closes with a null code, so `resolve(code ?? 0)`
    // yields exitCode 0, and a process killed mid-stream never emits a
    // stopReason. Un-stamped, the abort is indistinguishable from success.
    expect(isFailedResult(result({}))).toBe(false);
  });

  test("a clean run is not a failure", () => {
    expect(isFailedResult(result({}))).toBe(false);
  });

  test("a failed result yields a readable message rather than throwing", () => {
    // getResultOutput is the fallback chain execute() uses to build the text
    // the model sees. On the abort path it now runs where it previously never
    // did, so it must be known not to throw on a bodiless result.
    const aborted = result({ exitCode: 1, stopReason: "aborted" });
    expect(() => getResultOutput(aborted)).not.toThrow();
    expect(getResultOutput(aborted)).toBe("(no output)");
  });

  test("an aborted result carrying stderr reports that stderr", () => {
    expect(
      getResultOutput(result({ exitCode: 1, stopReason: "aborted", stderr: "terminated" })),
    ).toBe("terminated");
  });
});