import { describe, expect, test } from "bun:test";
import {
  applyCd,
  base,
  expandCommandAlias,
  PROTECTED_BRANCHES,
  type CwdState,
} from "./git-command.ts";

// This module is the shared seam two enforcement guards read, so its own
// contract is what protects them: a mutation of the branch policy or of the
// alias-expansion builtin list would silently widen what a guard lets through.

describe("PROTECTED_BRANCHES read-only view", () => {
  test("answers membership and size for the four trunk branches", () => {
    expect([...PROTECTED_BRANCHES].sort()).toEqual(["main", "master", "production", "release"]);
    expect(PROTECTED_BRANCHES.size).toBe(4);
    for (const branch of ["main", "master", "release", "production"]) {
      expect(PROTECTED_BRANCHES.has(branch)).toBe(true);
    }
    expect(PROTECTED_BRANCHES.has("feature/x")).toBe(false);
  });

  test("exposes no mutators, so a cast cannot widen or clear the policy", () => {
    // `ReadonlySet` is a type; the point of the view is that the mutators do
    // not exist on the object at all. A guard subtly weakened from elsewhere
    // would otherwise be invisible to every existing test.
    const mutable = PROTECTED_BRANCHES as unknown as Set<string>;
    expect(typeof mutable.add).toBe("undefined");
    expect(typeof mutable.delete).toBe("undefined");
    expect(typeof mutable.clear).toBe("undefined");
    expect(() => mutable.add("feature/x")).toThrow();
    expect(() => mutable.delete("release")).toThrow();
    expect(() => mutable.clear()).toThrow();
    // Membership survived every attempt.
    expect([...PROTECTED_BRANCHES].sort()).toEqual(["main", "master", "production", "release"]);
  });

  test("forEach hands back this read-only view, never the mutatable set", () => {
    // `Set.prototype.forEach` passes the real Set as the callback's third
    // argument. Passing it through would reopen exactly the cast hole the
    // view exists to close, so the callback must receive the view.
    const third: unknown[] = [];
    const seen: string[] = [];
    PROTECTED_BRANCHES.forEach((value, value2, set) => {
      seen.push(value);
      expect(value2).toBe(value);
      third.push(set);
      expect(typeof (set as unknown as Set<string>).clear).toBe("undefined");
    });
    expect(seen.sort()).toEqual(["main", "master", "production", "release"]);
    // Same object every iteration, and it is the exported view.
    for (const set of third) expect(set).toBe(PROTECTED_BRANCHES);
    expect([...PROTECTED_BRANCHES].sort()).toEqual(["main", "master", "production", "release"]);
  });

  test("forEach honours thisArg", () => {
    const context = { hits: 0 };
    PROTECTED_BRANCHES.forEach(function (this: typeof context) { this.hits += 1; }, context);
    expect(context.hits).toBe(4);
  });

  test("forEach and entries read the same members", () => {
    const seen: string[] = [];
    PROTECTED_BRANCHES.forEach((value) => seen.push(value));
    expect(seen.sort()).toEqual(["main", "master", "production", "release"]);
    expect([...PROTECTED_BRANCHES.entries()].map(([k]) => k).sort())
      .toEqual(["main", "master", "production", "release"]);
  });
});

describe("expandCommandAlias", () => {
  test("expands an in-command alias to its real subcommand", () => {
    expect(expandCommandAlias("ci", ["-m", "msg"], ["-c", "alias.ci=commit"])).toEqual({
      subcommand: "commit",
      rest: ["-m", "msg"],
    });
  });

  test("leaves a real builtin alone even when an alias shadows it", () => {
    // git runs the builtin and ignores the alias, so expanding here would make
    // a guard inspect a command that never runs.
    expect(expandCommandAlias("status", [], ["-c", "alias.status=commit"])).toEqual({
      subcommand: "status",
      rest: [],
    });
  });

  test("does not expand a `!`-prefixed shell body, nor an undefined alias", () => {
    expect(expandCommandAlias("sh", [], ["-c", "alias.sh=!rm -rf /"])).toEqual({
      subcommand: "sh",
      rest: [],
    });
    expect(expandCommandAlias("nope", [], [])).toEqual({ subcommand: "nope", rest: [] });
  });

  test("stops on an alias cycle instead of looping", () => {
    expect(
      expandCommandAlias("a", [], ["-c", "alias.a=b", "-c", "alias.b=a"]),
    ).toEqual({ subcommand: "a", rest: [] });
  });
});

describe("base — the command name both guards gate on", () => {
  test("drops a trailing .exe so cd.exe / pushd.exe / git.exe read as their command", () => {
    expect(base("cd")).toBe("cd");
    expect(base("cd.exe")).toBe("cd");
    expect(base("pushd.exe")).toBe("pushd");
    expect(base("/usr/bin/git.exe")).toBe("git");
    // Backslash is NOT a separator: callers gate with this same rule, so a
    // second interpretation here would desync cwd tracking from the gate that
    // decides whether a guarded command runs at all.
    expect(base("C:\\bin\\cd")).toBe("C:\\bin\\cd");
  });

  test("applyCd tracks pushd.exe because the caller's gate already accepts it", () => {
    // The gate strips `.exe` before deciding this token is a pushd, so the
    // tracker must agree — otherwise the pushed directory is silently dropped
    // and a later `popd` resolves against the wrong cwd.
    expect(applyCd(["pushd.exe", "/tmp"], { path: "/repo" })).toEqual({
      path: "/tmp",
      stack: ["/repo"],
    });
  });
});

describe("applyCd", () => {
  const at = (path: string): CwdState => ({ path });

  test("resolves a relative destination against the current path", () => {
    expect(applyCd(["cd", "sub"], at("/repo"))).toEqual({ path: "/repo/sub", stack: [] });
  });

  test("marks a shell-expanded destination unresolved so callers fail closed", () => {
    expect(applyCd(["cd", "$DIR"], at("/repo"))).toEqual({
      path: "/repo",
      unresolved: "cd $DIR",
      stack: [],
    });
  });

  test("popd restores the pushed entry, and an empty stack stays unresolved", () => {
    expect(applyCd(["pushd", "/tmp"], at("/repo"))).toEqual({ path: "/tmp", stack: ["/repo"] });
    expect(applyCd(["popd"], { path: "/tmp", stack: ["/repo"] })).toEqual({ path: "/repo", stack: [] });
    expect(applyCd(["popd"], at("/repo")).unresolved).toBeDefined();
  });
});