import { describe, expect, it } from "bun:test";
import {
  findMergeSites,
  injectMatchHeadCommit,
  parsePrUrl,
  parseRestMergeEndpoint,
} from "../index.ts";
import {
  cwd,
} from "./helpers.ts";

describe("parsePrUrl", () => {
  it("parses a standard PR URL", () => {
    expect(parsePrUrl("https://github.com/tan-yong-sheng/pi-extensions/pull/132")).toEqual({
      owner: "tan-yong-sheng",
      repo: "pi-extensions",
      number: 132,
      host: "github.com",
    });
  });
  it("parses an enterprise-host URL", () => {
    expect(parsePrUrl("https://github.company.com/acme/widgets/pull/7")).toEqual({
      owner: "acme",
      repo: "widgets",
      number: 7,
      host: "github.company.com",
    });
  });
  it("rejects non-PR URLs", () => {
    expect(parsePrUrl("https://github.com/o/r/issues/1")).toBeNull();
    expect(parsePrUrl("not a url")).toBeNull();
  });
});

describe("parseRestMergeEndpoint", () => {
  it("parses the REST merge path", () => {
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5/merge")).toEqual({
      owner: "o",
      repo: "r",
      number: 5,
      async: false,
    });
    expect(parseRestMergeEndpoint("/repos/o/r/pulls/5/merge/")).toEqual({
      owner: "o",
      repo: "r",
      number: 5,
      async: false,
    });
  });
  it("parses merge endpoints with query and fragment suffixes", () => {
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5/merge?foo=bar")).toEqual({
      owner: "o",
      repo: "r",
      number: 5,
      async: false,
    });
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5/merge-async?foo=bar#frag")).toEqual({
      owner: "o",
      repo: "r",
      number: 5,
      async: true,
    });
  });
  it("rejects non-merge paths", () => {
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5")).toBeNull();
    expect(parseRestMergeEndpoint("repos/o/r/issues/5")).toBeNull();
  });
});


describe("findMergeSites", () => {
  it("detects the bare form", () => {
    const sites = findMergeSites("gh pr merge 132", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].number).toBe(132);
    expect(sites[0].selector).toBe("132");
    expect(sites[0].cwd).toBe(cwd);
  });

  it("detects with no positional (current branch)", () => {
    const sites = findMergeSites("gh pr merge", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].selector).toBeUndefined();
  });

  it("detects merge strategy flags and ignores their values", () => {
    for (const cmd of [
      "gh pr merge 5 --merge",
      "gh pr merge 5 -m",
      "gh pr merge 5 --squash -d",
      "gh pr merge 5 --rebase --delete-branch",
      "gh pr merge 5 --auto",
    ]) {
      const sites = findMergeSites(cmd, cwd);
      expect(sites, cmd).toHaveLength(1);
      expect(sites[0].number, cmd).toBe(5);
    }
  });

  it("does not mistake value-flag contents for the PR number", () => {
    const sites = findMergeSites('gh pr merge --subject "fix" --body "body" 42', cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].number).toBe(42);
  });

  it("captures --admin", () => {
    const sites = findMergeSites("gh pr merge 5 --admin", cwd);
    expect(sites[0].admin).toBe(true);
  });

  it("captures -R/--repo override", () => {
    expect(findMergeSites("gh pr merge 5 -R owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
    expect(findMergeSites("gh pr merge 5 --repo owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
    expect(findMergeSites("gh pr merge 5 --repo=owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
  });

  it("captures GH_REPO env override", () => {
    const sites = findMergeSites("GH_REPO=owner/repo gh pr merge 5", cwd);
    expect(sites[0].repoOverride).toBe("owner/repo");
  });

  it("parses a PR URL positional", () => {
    const sites = findMergeSites("gh pr merge https://github.com/o/r/pull/9", cwd);
    expect(sites[0].number).toBe(9);
    expect(sites[0].owner).toBe("o");
    expect(sites[0].repoName).toBe("r");
  });

  it("treats a branch positional as a selector without a number", () => {
    const sites = findMergeSites("gh pr merge feature-x", cwd);
    expect(sites[0].selector).toBe("feature-x");
    expect(sites[0].number).toBeUndefined();
  });

  it("detects absolute-path and wrapper prefixes", () => {
    for (const cmd of [
      "/usr/bin/gh pr merge 5",
      "sudo gh pr merge 5",
      "env gh pr merge 5",
      "nice gh pr merge 5",
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(1);
    }
  });

  it("detects merges behind the rtk proxy and its executor subcommands", () => {
    for (const cmd of [
      "rtk gh pr merge 5",
      "/usr/bin/rtk gh pr merge 5",
      "rtk -v gh pr merge 5",
      "sudo rtk gh pr merge 5",
      "rtk err gh pr merge 5",
      "rtk summary gh pr merge 5",
      "rtk test gh pr merge 5",
      "rtk bypass gh pr merge 5",
      'rtk run -c "gh pr merge 5"',
      'rtk run --command="gh pr merge 5"',
      'rtk err --shell bash "gh pr merge 5"',
      "rtk err -- gh pr merge 5",
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(1);
    }
  });

  it("does not treat rtk's internal subcommands or quoted argv as merges", () => {
    for (const cmd of [
      "rtk rewrite gh pr merge 5",
      "rtk gh pr view 5",
      "rtk --version",
      "rtk --help",
      "rtk --help gh pr merge 5",
      'rtk err "gh pr merge 5"',
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(0);
    }
  });

  it("tracks cd before the merge", () => {
    const sites = findMergeSites("cd /repo && gh pr merge 5", cwd);
    expect(sites[0].cwd).toBe("/repo");
  });

  it("does not leak subshell cd to the parent", () => {
    const sites = findMergeSites("(cd /sub && gh pr merge 1); gh pr merge 2", cwd);
    expect(sites[0].cwd).toBe("/sub");
    expect(sites[1].cwd).toBe(cwd);
  });

  it("detects merges inside $() and bash -c", () => {
    expect(findMergeSites('echo $(gh pr merge 5)', cwd)).toHaveLength(1);
    expect(findMergeSites('bash -c "gh pr merge 5"', cwd)).toHaveLength(1);
  });

  it("does not flag non-merge gh commands", () => {
    for (const cmd of [
      "gh pr view 5",
      "gh pr checks 5",
      "gh pr status",
      "gh api repos/o/r/pulls/5",
      "gh api repos/o/r/pulls/5/merge", // GET, no -X PUT
      "gh api graphql -f query=query{repository{pullRequest(number:5){id}}}",
      "gh api graphql -f 'query=mutation{resolveReviewThread(input:{threadId:\"x\"}){thread{isResolved}}}'",
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(0);
    }
  });

  it("detects REST merge with PUT", () => {
    const sites = findMergeSites("gh api repos/o/r/pulls/5/merge -X PUT", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].owner).toBe("o");
    expect(sites[0].repoName).toBe("r");
    expect(sites[0].number).toBe(5);
  });

  it("refuses ambiguous GraphQL query fields", () => {
    const sites = findMergeSites(
      "gh api graphql -f 'query=query{viewer{login}}' -f 'query=mutation{mergePullRequest}'",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("more than one query field");
  });

  it("refuses a REST merge with two sha fields", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT -f sha=abc1234 -f sha=def5678",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("more than one `sha` field");
  });

  it("refuses a REST merge on another host", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT --hostname ghe.example.com",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("non-github.com host");
  });

  it("refuses a REST merge through an absolute URL on another host", () => {
    const sites = findMergeSites(
      "gh api -X PUT https://ghe.example.com/api/v3/repos/o/r/pulls/5/merge",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("non-github.com host");
  });

  it("allows a REST merge through the canonical api.github.com URL", () => {
    const sites = findMergeSites(
      "gh api -X PUT https://api.github.com/repos/o/r/pulls/5/merge -f sha=abc1234",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toBeUndefined();
    expect(sites[0].apiPin).toBe("abc1234");
  });

  it("reads the head pin out of a REST merge", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT -f sha=abc1234",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].apiPin).toBe("abc1234");
  });

  it("marks the asynchronous merge endpoint", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge-async -X PUT -f sha=abc1234",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].asyncMerge).toBe(true);
    expect(sites[0].apiPin).toBe("abc1234");
  });

  it("notices an async merge that asks to skip the repository rules", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge-async -X PUT -f sha=abc1234 -f bypass_rules=true",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].bypassRules).toBe(true);
  });

  it("still notices a REST merge that asks to skip the repository rules", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT -f sha=abc1234 -f bypass_rules=true",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].bypassRules).toBe(true);
  });

  it("allows the asynchronous merge endpoint for stack checking", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge-async -X PUT -f sha=abc1234",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].asyncMerge).toBe(true);
    expect(sites[0].unverifiable).toBeUndefined();
  });

  it("parses merge-async endpoints with query parameters", () => {
    const sites = findMergeSites(
      "gh api -X PUT 'repos/o/r/pulls/5/merge-async?foo=bar'",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].asyncMerge).toBe(true);
    expect(sites[0].unverifiable).toBeUndefined();
  });

  it("accepts an absolute merge-async URL without exposing URL credentials", () => {
    const username = "url-user";
    const password = "not-a-secret-test-value";
    const endpoint = `https://${username}:${password}@ghe.example.com/repos/o/r/pulls/5/merge-async`;
    const sites = findMergeSites(`gh api -X PUT "${endpoint}"`, cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("non-github.com host");
    expect(sites[0].label).not.toContain(username);
    expect(sites[0].label).not.toContain(password);
  });

  it("ignores REST writes that are not merges", () => {
    expect(
      findMergeSites("gh api repos/o/r/pulls/5 -X PATCH --input body.json", cwd),
    ).toHaveLength(0);
    expect(
      findMergeSites("gh api -X PATCH https://ghe.example.com/repos/o/r/issues/5", cwd),
    ).toHaveLength(0);
  });
});

describe("injectMatchHeadCommit", () => {
  it("pins the head oid after the gh pr merge keyword", () => {
    expect(injectMatchHeadCommit("gh pr merge 12 --squash", "abc1234")).toBe(
      "gh pr merge --match-head-commit abc1234 12 --squash",
    );
  });

  it("refuses to touch a command that is not a gh pr merge", () => {
    expect(injectMatchHeadCommit("gh pr view 12", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("git push origin main", "abc1234")).toBeNull();
  });

  it("refuses a second injection or a malformed oid", () => {
    expect(injectMatchHeadCommit("gh pr merge --match-head-commit old 12", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("gh pr merge 12", "not-an-oid")).toBeNull();
    expect(injectMatchHeadCommit("gh pr merge 12 && gh pr merge 12", "abc1234")).toBeNull();
  });

  it("ignores a mention inside a quoted argument", () => {
    expect(injectMatchHeadCommit('gh pr merge 12 --body "see gh pr merge docs"', "abc1234")).toBe(
      'gh pr merge --match-head-commit abc1234 12 --body "see gh pr merge docs"',
    );
  });

  it("refuses when the only mention is an echo argument", () => {
    expect(injectMatchHeadCommit("echo 'gh pr merge 12'", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("printf gh pr merge 12", "abc1234")).toBeNull();
  });
});

describe("query scanning and REST bodies", () => {
  it("refuses a REST merge with two bypass_rules fields", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT -f sha=abc1234 -f bypass_rules=false -f bypass_rules=true",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("more than one `bypass_rules` field");
  });

  it("refuses an async merge with two bypass_rules fields", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge-async -X PUT -f sha=abc1234 -f bypass_rules=false -f bypass_rules=true",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("more than one `bypass_rules` field");
  });

  it("refuses a REST merge whose body comes from --input", () => {
    const sites = findMergeSites(
      "gh api repos/o/r/pulls/5/merge -X PUT --input body.json",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("read from a file or stdin");
  });
});
