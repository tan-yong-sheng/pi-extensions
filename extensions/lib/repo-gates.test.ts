import { describe, expect, test } from "bun:test";
import {
  checkDivergence,
  checkFileSize,
  checkPrSize,
  DEFAULT_FILE_SIZE_CONFIG,
  matchesGlob,
  type GitResult,
  type GitRunner,
} from "./repo-gates.ts";
import { findPushSites, PUSH_DESTINATION_UNKNOWN, pushDestinationRef, pushSourceRef } from "../git-trunk-commit-guard.ts";

// The gates are only as trustworthy as their decision logic, so these tests
// drive each verdict through a fake git runner keyed on the exact argv the
// implementation issues. A mutation that flips a comparison or drops a skip
// rule would change a verdict here.

function ok(stdout = ""): GitResult {
  return { code: 0, stdout, stderr: "" };
}

function fail(): GitResult {
  return { code: 128, stdout: "", stderr: "fatal" };
}

function runner(map: Record<string, GitResult>): GitRunner {
  return async (args) => map[args.join(" ")] ?? ok();
}

/** A runner where every git call fails: no ref resolves, no merge-base. */
const failRunner: GitRunner = async () => fail();

const DEFAULTS = DEFAULT_FILE_SIZE_CONFIG;

describe("matchesGlob", () => {
  test("matches ** across separators and * within one segment", () => {
    expect(matchesGlob("a/**/c.ts", "a/b/c.ts")).toBe(true);
    expect(matchesGlob("a/**/c.ts", "a/x/c.ts")).toBe(true);
    expect(matchesGlob("a/*.ts", "a/b/c.ts")).toBe(false);
    expect(matchesGlob("**/package-lock.json", "package-lock.json")).toBe(true);
    expect(matchesGlob("**/bun.lockb", "x/y/z/bun.lockb")).toBe(true);
    expect(matchesGlob("*.ts", "foo.ts")).toBe(true);
    expect(matchesGlob("*.ts", "foo.tsx")).toBe(false);
  });

  test("**/ matches ZERO directories, so root files are skipped", () => {
    // The regression this guards: `**` → `.*` yields `^.*/bun\.lock$`, which
    // requires a `/` and misses every lockfile at the repo root.
    expect(matchesGlob("**/bun.lock", "bun.lock")).toBe(true);
    expect(matchesGlob("**/bun.lock", "nested/deep/bun.lock")).toBe(true);
    expect(matchesGlob("**/node_modules/**", "node_modules/pkg/index.js")).toBe(true);
    expect(matchesGlob("**/node_modules/**", "src/node_modules_fake/x")).toBe(false);
  });
});

describe("DEFAULT_FILE_SIZE_CONFIG", () => {
  test("pins the project budgets", () => {
    expect(DEFAULTS.maxTokens).toBe(5000);
    expect(DEFAULTS.warnTokens).toBe(4000);
    expect(DEFAULTS.bytesPerToken).toBe(4);
    expect(DEFAULTS.legacyGrowthToleranceBytes).toBe(512);
  });

  test("offers no per-path exemption", () => {
    // There is no allowlist and no config file: a staged file over the limit
    // is always blocked. Nothing in the repository can exempt a path.
    expect(Object.keys(DEFAULTS)).not.toContain("allowlist");
  });
});

describe("checkFileSize", () => {
  const staged = "diff --cached --name-status -z --diff-filter=ACMR -M";
  const numstat = "diff --cached --numstat -z -M";

  test("blocks a new staged file over the token limit", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000big.ts\u0000"),
      [numstat]: ok("1\t1\tbig.ts\u0000"),
      "cat-file -s :big.ts": ok(String(5001 * 4)),
      "cat-file -s HEAD:big.ts": fail(),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(1);
    expect(v.blocked[0]?.path).toBe("big.ts");
    expect(v.blocked[0]?.isNew).toBe(true);
    expect(v.warned).toHaveLength(0);
  });

  test("blocks an over-limit file with no exemption path", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000plan.md\u0000"),
      [numstat]: ok("1\t1\tplan.md\u0000"),
      "cat-file -s :plan.md": ok(String(5001 * 4)),
      "cat-file -s HEAD:plan.md": fail(),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(1);
    expect(v.blocked[0]?.path).toBe("plan.md");
    expect(v.warned).toHaveLength(0);
  });

  test("blocks a file that grew past the legacy tolerance", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000big.ts\u0000"),
      [numstat]: ok("1\t1\tbig.ts\u0000"),
      "cat-file -s :big.ts": ok(String(20000 + 513)),
      "cat-file -s HEAD:big.ts": ok("20000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(1);
    expect(v.blocked[0]?.isNew).toBe(false);
  });

  test("warns (ratchet) for an over-limit file that grew within tolerance", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000big.ts\u0000"),
      [numstat]: ok("1\t1\tbig.ts\u0000"),
      "cat-file -s :big.ts": ok("30100"),
      "cat-file -s HEAD:big.ts": ok("30000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(0);
    expect(v.warned.some((w) => w.reason.includes("legacy file grew within tolerance"))).toBe(true);
  });

  test("is silent for an over-limit file that did not grow at all", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000big.ts\u0000"),
      [numstat]: ok("1\t1\tbig.ts\u0000"),
      "cat-file -s :big.ts": ok("30000"),
      "cat-file -s HEAD:big.ts": ok("30000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(0);
    expect(v.warned).toHaveLength(0);
  });

  test("skips lockfiles and binaries", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000bun.lock\u0000A\u0000img.png\u0000A\u0000small.ts\u0000"),
      [numstat]: ok("-\t-\timg.png\u0000"),
      // Oversized and new: only the skip rules keep these out of `blocked`.
      "cat-file -s :bun.lock": ok(String(6000 * 4)),
      "cat-file -s HEAD:bun.lock": fail(),
      "cat-file -s :img.png": ok(String(6000 * 4)),
      "cat-file -s HEAD:img.png": fail(),
      "cat-file -s :small.ts": ok("100"),
      "cat-file -s HEAD:small.ts": ok("100"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(0);
    expect(v.warned).toHaveLength(0);
  });

  test("judges a rename against its source blob instead of calling it new", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("R100\u0000old.ts\u0000new.ts\u0000"),
      [numstat]: ok("0\t0\t\u0000old.ts\u0000new.ts\u0000"),
      "cat-file -s :new.ts": ok("30000"),
      "cat-file -s HEAD:old.ts": ok("30000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(0);
    expect(v.warned).toHaveLength(0);
  });

  test("blocks a rename that grows past the tolerance", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("R090\u0000old.ts\u0000new.ts\u0000"),
      [numstat]: ok("10\t2\t\u0000old.ts\u0000new.ts\u0000"),
      "cat-file -s :new.ts": ok("30000"),
      "cat-file -s HEAD:old.ts": ok("20000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(1);
    expect(v.blocked[0]?.path).toBe("new.ts");
    expect(v.blocked[0]?.isNew).toBe(false);
  });

  test("blocks a file that crosses the limit from under it", async () => {
    // Under the limit at HEAD, over it now: the growth tolerance must not
    // apply to files that were not already oversized.
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000near.ts\u0000"),
      [numstat]: ok("1\t1\tnear.ts\u0000"),
      "cat-file -s :near.ts": ok(String(20000 + 100)),
      "cat-file -s HEAD:near.ts": ok("19000"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(1);
    expect(v.blocked[0]?.isNew).toBe(false);
  });

  test("warns when approaching the limit but under it", async () => {
    const map: Record<string, GitResult> = {
      [staged]: ok("A\u0000mid.ts\u0000"),
      [numstat]: ok("1\t1\tmid.ts\u0000"),
      "cat-file -s :mid.ts": ok(String(4500 * 4)),
      "cat-file -s HEAD:mid.ts": ok("100"),
    };
    const v = await checkFileSize(runner(map), DEFAULTS);
    expect(v.blocked).toHaveLength(0);
    expect(v.warned.some((w) => w.reason.includes("approaching"))).toBe(true);
  });
});

describe("checkPrSize", () => {
  // envBase "trunk" short-circuits resolveBase at the first isCommit check.
  function prMap(linesPerFile: number, files: number, binary = false): Record<string, GitResult> {
    const numRows = Array.from({ length: files }, (_, i) => (binary ? `-\t-\tf${i}` : `${linesPerFile}\t0\tf${i}`)).join("\n");
    const nameRows = Array.from({ length: files }, (_, i) => `f${i}`).join("\n");
    return {
      "rev-parse --verify trunk^{commit}": ok("d34db33f\n"),
      "merge-base trunk HEAD": ok("d34db33f\n"),
      "diff --numstat d34db33f...HEAD": ok(numRows),
      "diff --name-only d34db33f...HEAD": ok(nameRows),
    };
  }

  test("blocks when changed lines exceed 1000", async () => {
    const v = await checkPrSize(runner(prMap(1100, 1)), "trunk");
    expect(v.status).toBe("block");
    if (v.status === "block") expect(v.reasons.join(" ")).toContain("1100 changed lines");
  });

  test("blocks when changed files exceed 20", async () => {
    const v = await checkPrSize(runner(prMap(1, 25)), "trunk");
    expect(v.status).toBe("block");
    if (v.status === "block") expect(v.reasons.join(" ")).toContain("25 changed files");
  });

  test("warns over the 500-line target but under the split threshold", async () => {
    const v = await checkPrSize(runner(prMap(700, 1)), "trunk"); // 700 > 500, <= 800
    expect(v.status).toBe("warn");
    if (v.status === "warn") expect(v.reasons.join(" ")).toContain("500-line target");
  });

  test("warns over the 800-line split threshold but under the hard gate", async () => {
    const v = await checkPrSize(runner(prMap(900, 1)), "trunk"); // 900 > 800, <= 1000
    expect(v.status).toBe("warn");
    if (v.status === "warn") expect(v.reasons.join(" ")).toContain("800-line split threshold");
  });

  test("warns when changed files exceed the 16-file review threshold", async () => {
    const v = await checkPrSize(runner(prMap(1, 17)), "trunk"); // 17 > 16, <= 20
    expect(v.status).toBe("warn");
    if (v.status === "warn") expect(v.reasons.join(" ")).toContain("17 changed files");
  });

  test("excludes generated paths from the budget", async () => {
    const map: Record<string, GitResult> = {
      "rev-parse --verify trunk^{commit}": ok("d34db33f\n"),
      "merge-base trunk HEAD": ok("d34db33f\n"),
      "diff --numstat d34db33f...HEAD": ok("1200\t0\tpackage-lock.json\n50\t0\tsrc.ts"),
      "diff --name-only d34db33f...HEAD": ok("package-lock.json\nsrc.ts"),
    };
    const v = await checkPrSize(runner(map), "trunk");
    expect(v.status).toBe("ok");
    expect(v.excludedLines).toBe(1200);
    expect(v.excludedFiles).toBe(1);
    expect(v.lines).toBe(50);
    expect(v.files).toBe(1);
  });

  test("a documented exception downgrades a block to a warning", async () => {
    const v = await checkPrSize(runner(prMap(1100, 1)), "trunk", "single generated-file move, reviewed");
    expect(v.status).toBe("warn");
    if (v.status === "warn") expect(v.reasons.join(" ")).toContain("exception: single generated-file move, reviewed");
  });

  test("an empty exception string does not downgrade the block", async () => {
    const v = await checkPrSize(runner(prMap(1100, 1)), "trunk", "   ");
    expect(v.status).toBe("block");
  });

  test("passes under budget", async () => {
    const v = await checkPrSize(runner(prMap(100, 3)), "trunk");
    expect(v.status).toBe("ok");
  });

  test("measures the pushed source ref, not HEAD", async () => {
    const map: Record<string, GitResult> = {
      "rev-parse --verify trunk^{commit}": ok("d34db33f\n"),
      "merge-base trunk side": ok("d34db33f\n"),
      "diff --numstat d34db33f...side": ok("2000\t0\tonly.ts"),
      "diff --name-only d34db33f...side": ok("only.ts"),
    };
    const v = await checkPrSize(runner(map), "trunk", undefined, "side");
    expect(v.status).toBe("block");
    if (v.status === "block") expect(v.reasons.join(" ")).toContain("2000 changed lines");
  });

  test("counts binary files as one file with no lines", async () => {
    const v = await checkPrSize(runner(prMap(0, 25, true)), "trunk");
    expect(v.status).toBe("block");
    if (v.status === "block") {
      expect(v.files).toBe(25);
      expect(v.lines).toBe(0);
    }
  });

  test("skips (status ok, base null) when no base resolves", async () => {
    const v = await checkPrSize(failRunner, "nonexistent-base");
    expect(v.status).toBe("ok");
    expect(v.base).toBeNull();
  });
});

describe("checkDivergence", () => {
  // resolveBase → isCommit; baseCommit → rev-parse (no --verify);
  // behind → rev-list --count HEAD..<base NAME>; merge-tree → baseCommit.
  function divMap(behind: string, merge: GitResult): Record<string, GitResult> {
    return {
      "rev-parse --verify origin/main^{commit}": ok("abc\n"),
      "rev-parse origin/main^{commit}": ok("abc123\n"),
      "rev-list --count HEAD..origin/main": ok(behind),
      "merge-tree --write-tree abc123 HEAD": merge,
    };
  }

  test("blocks on merge conflict and names the conflicting paths", async () => {
    const v = await checkDivergence(runner(divMap("3\n", {
      code: 1,
      stdout: "CONFLICT (content): Merge conflict in x.ts\nAuto-merging y.ts\n",
      stderr: "",
    })), "origin/main");
    expect(v.status).toBe("block");
    if (v.status === "block") expect(v.conflicts.some((l) => l.includes("x.ts"))).toBe(true);
  });

  test("warns when behind but merges cleanly", async () => {
    const v = await checkDivergence(runner(divMap("2\n", ok(""))), "origin/main");
    expect(v.status).toBe("warn");
    if (v.status === "warn") expect(v.behind).toBe(2);
  });

  test("passes when up to date and clean", async () => {
    const v = await checkDivergence(runner(divMap("0\n", ok(""))), "origin/main");
    expect(v.status).toBe("ok");
  });

  test("does not block when merge-tree fails for a non-conflict reason", async () => {
    const v = await checkDivergence(runner(divMap("0\n", fail())), "origin/main");
    expect(v.status).toBe("ok");
  });

  test("checks divergence of the pushed source ref", async () => {
    const map: Record<string, GitResult> = {
      "rev-parse --verify origin/main^{commit}": ok("abc\n"),
      "rev-parse origin/main^{commit}": ok("abc123\n"),
      "rev-list --count side..origin/main": ok("1\n"),
      "merge-tree --write-tree abc123 side": ok(""),
    };
    const v = await checkDivergence(runner(map), "origin/main", "side");
    expect(v.status).toBe("warn");
  });
});

describe("pushSourceRef", () => {
  test("uses the refspec source side", () => {
    expect(pushSourceRef(["origin", "feature"])).toBe("feature");
    expect(pushSourceRef(["origin", "feature:main"])).toBe("feature");
    expect(pushSourceRef(["origin", "+HEAD:refs/heads/new"])).toBe("HEAD");
  });

  test("falls back to HEAD when the push does not name one ref", () => {
    expect(pushSourceRef(["origin"])).toBe("HEAD");
    expect(pushSourceRef(["origin", "a", "b"])).toBe("HEAD");
  });

  test("skips push options and their values", () => {
    expect(pushSourceRef(["-o", "ci.skip", "origin", "main"])).toBe("main");
    expect(pushSourceRef(["--force-with-lease", "origin", "main"])).toBe("main");
  });

  test("treats every positional after --repo as a refspec", () => {
    expect(pushSourceRef(["--repo=https://github.com/o/r", "feature:main"])).toBe("feature");
    expect(pushSourceRef(["--repo", "https://github.com/o/r", "feature:main"])).toBe("feature");
    expect(pushSourceRef(["--repo=https://github.com/o/r", "feature"])).toBe("feature");
    expect(pushSourceRef(["--repo=https://github.com/o/r"])).toBe("HEAD");
    expect(pushSourceRef(["--repo=https://github.com/o/r", "a:main", "b:dev"])).toBe("HEAD");
  });
});

describe("pushDestinationRef", () => {
  test("uses the refspec destination side", () => {
    expect(pushDestinationRef(["origin", "feature:main"])).toBe("main");
    expect(pushDestinationRef(["origin", "HEAD:main"])).toBe("main");
    expect(pushDestinationRef(["origin", "+HEAD:refs/heads/new"])).toBe("refs/heads/new");
  });

  test("a bare refspec names the same ref on both sides", () => {
    expect(pushDestinationRef(["origin", "feature"])).toBe("feature");
    expect(pushDestinationRef(["origin", "HEAD"])).toBe("HEAD");
  });

  test("is unknown when the push does not name one ref", () => {
    expect(pushDestinationRef(["origin"])).toBe(PUSH_DESTINATION_UNKNOWN);
    expect(pushDestinationRef(["origin", "a", "b"])).toBe(PUSH_DESTINATION_UNKNOWN);
    expect(pushDestinationRef(["origin", "src:"])).toBe(PUSH_DESTINATION_UNKNOWN);
  });

  test("skips push options and their values", () => {
    expect(pushDestinationRef(["-o", "ci.skip", "origin", "main"])).toBe("main");
    expect(pushDestinationRef(["--force-with-lease", "origin", "feature:main"])).toBe("main");
  });

  test("treats every positional after --repo as a refspec", () => {
    expect(pushDestinationRef(["--repo=https://github.com/o/r", "feature:main"])).toBe("main");
    expect(pushDestinationRef(["--repo", "https://github.com/o/r", "feature:main"])).toBe("main");
    expect(pushDestinationRef(["--repo=https://github.com/o/r", "feature"])).toBe("feature");
    expect(pushDestinationRef(["--repo=https://github.com/o/r"])).toBe(PUSH_DESTINATION_UNKNOWN);
  });
});

describe("findPushSites", () => {
  test("finds a plain push", () => {
    const sites = findPushSites("git push origin HEAD", "/repo");
    expect(sites).toHaveLength(1);
    expect(sites[0]?.cwd).toBe("/repo");
  });

  test("exposes the remote branch each push writes to", () => {
    const colon = findPushSites("git push origin feature:main", "/repo");
    expect(colon[0]?.destination).toBe("main");
    expect(colon[0]?.source).toBe("feature");
    const bare = findPushSites("git push origin feature", "/repo");
    expect(bare[0]?.destination).toBe("feature");
    const head = findPushSites("git push origin HEAD:main", "/repo");
    expect(head[0]?.destination).toBe("main");
    const unknown = findPushSites("git push origin", "/repo");
    expect(unknown[0]?.destination).toBe(PUSH_DESTINATION_UNKNOWN);
  });

  test("reads the refspec of a --repo push", () => {
    const sites = findPushSites("git push --repo=https://github.com/o/r feature:main", "/repo");
    expect(sites).toHaveLength(1);
    expect(sites[0]?.source).toBe("feature");
    expect(sites[0]?.destination).toBe("main");
  });

  test("keeps each push site's own destination in one command", () => {
    const sites = findPushSites("git push origin a:b && git push upstream c", "/repo");
    expect(sites.map((s) => s.destination)).toEqual(["b", "c"]);
  });

  test("skips --dry-run, --delete and --tags", () => {
    expect(findPushSites("git push --dry-run origin HEAD", "/repo")).toHaveLength(0);
    expect(findPushSites("git push -n origin HEAD", "/repo")).toHaveLength(0);
    expect(findPushSites("git push --delete origin old", "/repo")).toHaveLength(0);
    expect(findPushSites("git push origin --tags", "/repo")).toHaveLength(0);
  });

  test("skips :dst / +:dst refspec deletes but measures src:dst pushes", () => {
    expect(findPushSites("git push origin :old-branch", "/repo")).toHaveLength(0);
    expect(findPushSites("git push origin +:old-branch", "/repo")).toHaveLength(0);
    expect(findPushSites("git push origin HEAD:refs/heads/new", "/repo")).toHaveLength(1);
    expect(findPushSites("git push origin +HEAD:refs/heads/new", "/repo")).toHaveLength(1);
    expect(findPushSites("git push git@github.com:org/repo.git main", "/repo")).toHaveLength(1);
  });

  test("respects cd targeting and carries -C globals through", () => {
    const cdSites = findPushSites("cd /other && git push origin HEAD", "/repo");
    expect(cdSites[0]?.cwd).toBe("/other");
    const cSites = findPushSites("git -C /else push origin HEAD", "/repo");
    expect(cSites[0]?.globals.join(" ")).toBe("-C /else");
  });

  test("finds push inside a shell -c payload and a subshell", () => {
    expect(findPushSites('sh -c "git push origin HEAD"', "/repo")).toHaveLength(1);
    expect(findPushSites("(cd /sub && git push origin HEAD)", "/repo")).toHaveLength(1);
  });

  test("carries command-prefix env assignments on the site", () => {
    const sites = findPushSites('PI_PR_SIZE_EXCEPTION="one reason" git push origin HEAD', "/repo");
    expect(sites).toHaveLength(1);
    expect(sites[0]?.env).toEqual({ PI_PR_SIZE_EXCEPTION: "one reason" });
  });

  test("env prefix does not leak to a later push in the same command", () => {
    const sites = findPushSites('PI_PR_SIZE_EXCEPTION=x git push origin a && git push origin b', "/repo");
    expect(sites).toHaveLength(2);
    expect(sites[0]?.env).toEqual({ PI_PR_SIZE_EXCEPTION: "x" });
    expect(sites[1]?.env).toBeUndefined();
  });
});
