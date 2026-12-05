import { base } from "../lib/git-command.ts";
import type { MergeTarget } from "./types.ts";
import { parsePrMergeArgs } from "./merge-args.ts";
import { DEFAULT_HOSTS, parseRestMergeEndpoint } from "./command-target.ts";

// gh api accepts a full URL for the REST endpoint. The canonical API host for
// github.com is api.github.com, which is not itself a repo host, so it is
// allowed here without widening DEFAULT_HOSTS for repo overrides and PR URLs.
const GITHUB_API_HOSTS = new Set(["api.github.com"]);

function isAllowedApiHost(host: string): boolean {
  const h = host.toLowerCase();
  return DEFAULT_HOSTS.has(h) || GITHUB_API_HOSTS.has(h);
}

const GH_API_VALUE_FLAGS = new Set([
  "-X", "--method",
  "-f", "--raw-field",
  "-F", "--field",
  "-H", "--header",
  "--input",
  "-q", "--jq",
  "--template",
  "--cache",
  "-p", "--preview",
  "--hostname",
]);


/**
 * Insert `--match-head-commit <oid>` right after the `gh pr merge` keyword so
 * GitHub itself refuses the merge if the head moved after we validated it.
 * Returns null when the command cannot be rewritten safely.
 */
/** True when `index` sits inside a single-, double-, or backtick quote. */

function parseGhApiArgs(args: string[]): MergeTarget | null {
  let method = "GET";
  let sawInput = false;
  let hostnameFlag: string | undefined;
  const positionals: string[] = [];
  const fields: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      for (let j = i + 1; j < args.length; j++) positionals.push(args[j]);
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      const inline = eq === -1 ? undefined : a.slice(eq + 1);
      if (name === "--method" || name === "-X") {
        if (inline !== undefined) method = inline.toUpperCase();
        else if (i + 1 < args.length) { i++; method = args[i].toUpperCase(); }
        continue;
      }
      if (name === "--raw-field" || name === "--field" || name === "-f" || name === "-F") {
        let fv: string | undefined = inline;
        if (fv === undefined && i + 1 < args.length) { i++; fv = args[i]; }
        if (fv !== undefined) fields.push(fv);
        continue;
      }
      if (name === "--input") {
        sawInput = true;
        if (inline === undefined && i + 1 < args.length) i++;
        continue;
      }
      if (name === "--hostname") {
        hostnameFlag = inline;
        if (hostnameFlag === undefined && i + 1 < args.length) {
          i++;
          hostnameFlag = args[i];
        }
        continue;
      }
      if (GH_API_VALUE_FLAGS.has(name)) {
        if (inline === undefined && i + 1 < args.length) i++;
        continue;
      }
      // Boolean gh api flags (--paginate, --slurp, --include, --silent, ...): skip.
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const flag = a.slice(0, 2);
      if (flag === "-X" || flag === "-f" || flag === "-F") {
        const attached = a.slice(2);
        if (flag === "-X") {
          if (attached.length > 0) method = attached.toUpperCase();
          else if (i + 1 < args.length) { i++; method = args[i].toUpperCase(); }
        } else {
          let fv = attached.length > 0 ? attached : undefined;
          if (fv === undefined && i + 1 < args.length) { i++; fv = args[i]; }
          if (fv !== undefined) fields.push(fv);
        }
        continue;
      }
      if (GH_API_VALUE_FLAGS.has(flag)) {
        if (a.length === 2 && i + 1 < args.length) i++;
        continue;
      }
      continue;
    }
    positionals.push(a);
  }

  const endpoint = positionals[0];
  if (endpoint === undefined) return null;

  // GraphQL merge mutations are deliberately unsupported by this change.
  // Refuse them rather than partially parsing mutation semantics.
  const isGraphql = endpoint === "graphql" || positionals.some((p) => p === "graphql");
  if (isGraphql) {
    // Read-only GraphQL calls are unaffected; merge mutations remain blocked.
    const queryFields = fields.filter((f) => f.startsWith("query="));
    // More than one query field is ambiguous: gh applies the last one, and
    // which one that is depends on gh's own parsing. Refuse the route instead
    // of guessing which query would run.
    if (queryFields.length > 1) {
      return {
        label: "gh api graphql mergePullRequest",
        route: "api",
        cwd: "",
        unverifiable: "the request carries more than one query field, so the query that would run cannot be identified",
      };
    }
    const queryField = queryFields[0];
    const query = queryField?.slice("query=".length) ?? "";
    // `-f query=@file` and `--input file` are not inspected. A merge mutation
    // inside them would skip every check, so those request forms fail closed.
    if (query.startsWith("@") || (queryField !== undefined && sawInput) || (queryField === undefined && sawInput)) {
      return {
        label: "gh api graphql mergePullRequest",
        route: "api",
        cwd: "",
        unverifiable: "GraphQL merge requests are not supported by this guard; use a REST merge with a verified `sha` pin",
      };
    }
    if (!query.includes("mergePullRequest")) return null;
    return {
      label: "gh api graphql mergePullRequest",
      route: "api",
      cwd: "",
      unverifiable: "GraphQL merge requests are not supported by this guard; use a REST merge with a verified `sha` pin",
    };
  }

  // REST merge: PUT/PATCH repos/{o}/{r}/pulls/{n}/merge or .../merge-async
  if (method === "PUT" || method === "PATCH") {
    for (const p of positionals) {
      const parsed = parseRestMergeEndpoint(p);
      if (parsed) {
        // The asynchronous stack route is recognized so it fails closed here
        // instead of running unchecked; the stack-aware follow-up enables it.
        if (parsed.async) {
          return {
            label: `gh api ${p}`,
            route: "api",
            cwd: "",
            unverifiable:
              "the asynchronous stack merge route (`merge-async`) is not supported by this guard yet; use `gh pr merge <n>` or the GitHub UI",
          };
        }
        // A body read from --input can carry the `sha` pin or `bypass_rules`
        // without the guard seeing them, so it cannot be checked. Refuse it.
        if (sawInput) {
          return {
            label: "gh api REST merge",
            route: "api",
            cwd: "",
            unverifiable:
              "the REST merge body is read from a file or stdin, so its head pin and rules cannot be inspected",
          };
        }
        // A merge on another host is read from that host but pinned against
        // github.com, so a REST merge on an enterprise host is refused rather
        // than checked against the same-number pull request on github.com.
        if (hostnameFlag !== undefined && !DEFAULT_HOSTS.has(hostnameFlag.toLowerCase())) {
          return {
            label: "gh api REST merge",
            route: "api",
            cwd: "",
            unverifiable: `the request targets a non-github.com host (${hostnameFlag})`,
          };
        }
        // An absolute endpoint URL names its own host, which the --hostname
        // flag does not override.
        if (/^https?:\/\//i.test(p)) {
          let host: string;
          try {
            host = new URL(p).host;
          } catch {
            return {
              label: "gh api REST merge",
              route: "api",
              cwd: "",
              unverifiable: `the endpoint is not a URL this guard can read (${p})`,
            };
          }
          if (!isAllowedApiHost(host)) {
            return {
              label: "gh api REST merge",
              route: "api",
              cwd: "",
              unverifiable: `the request targets a non-github.com host (${host})`,
            };
          }
        }
        const t: MergeTarget = {
          label: `gh api ${p}`,
          route: "api",
          owner: parsed.owner,
          repoName: parsed.repo,
          number: parsed.number,
          cwd: "",
        };
        // `sha` is the endpoint's own head pin: GitHub refuses the merge when
        // the head has moved past it, so a merge that carries it is pinned.
        // More than one `sha` field is ambiguous (gh applies the last one),
        // so such a request is refused rather than pinned to the wrong one.
        const shas = fields.filter((f) => f.startsWith("sha="));
        if (shas.length > 1) {
          return {
            label: `gh api ${p}`,
            route: "api",
            cwd: "",
            unverifiable: "the request carries more than one `sha` field, so the head pin it would use is ambiguous",
          };
        }
        if (shas.length === 1) t.apiPin = shas[0].slice("sha=".length);
        // `bypass_rules` tells GitHub to skip the repository rules for this
        // merge, the same thing `gh pr merge --admin` does. The guard refuses
        // that, so it has to see it.
        const bypassFields = fields.filter((f) => f.startsWith("bypass_rules="));
        if (bypassFields.length > 1) {
          return {
            label: "gh api REST merge",
            route: "api",
            cwd: "",
            unverifiable:
              "the request carries more than one `bypass_rules` field, so the one that takes effect cannot be identified",
          };
        }
        if (bypassFields.length === 1 && /^(true|1)$/i.test(bypassFields[0].slice("bypass_rules=".length))) {
          t.bypassRules = true;
        }
        return t;
      }
    }
  }
  return null;
}

/** Recognize a `gh` invocation and return its merge target, or null. */
export function parseGhCall(toks: string[]): MergeTarget | null {
  if (toks.length < 2) return null;
  if (base(toks[0]) !== "gh") return null;
  const sub = toks[1];
  if (sub === "pr" && toks[2] === "merge") {
    const t = parsePrMergeArgs(toks.slice(3));
    if (t) return t;
    return null;
  }
  if (sub === "api") {
    return parseGhApiArgs(toks.slice(2));
  }
  return null;
}

