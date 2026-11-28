import { base } from "../lib/git-command.ts";
import type { MergeTarget } from "./types.ts";
import { parsePrMergeArgs } from "./merge-args.ts";
import { DEFAULT_HOSTS, parseRestMergeEndpoint } from "./command-target.ts";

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

  // GraphQL merge mutation.
  const isGraphql = endpoint === "graphql" || positionals.some((p) => p === "graphql");
  if (isGraphql) {
    const queryFields = fields.filter((f) => f.startsWith("query="));
    const queryField = queryFields[0];
    const query = queryField ? queryField.slice("query=".length) : "";
    // More than one query field is ambiguous: gh applies the last one, and
    // which one that is depends on gh's own parsing. Refuse the route instead
    // of guessing which query would run.
    if (queryFields.length > 1) {
      return {
        label: "gh api graphql mergePullRequest",
        route: "api",
        cwd: "",
        unverifiable:
          "the request carries more than one query field, so the query that would run cannot be identified",
      };
    }
    // A query read from a file, stdin, or --input cannot be inspected, so a
    // mergePullRequest inside it would skip every check. Refuse that route.
    if (queryField === undefined || query.startsWith("@")) {
      if (sawInput || query.startsWith("@")) {
        return {
          label: "gh api graphql mergePullRequest",
          route: "api",
          cwd: "",
          unverifiable:
            "the GraphQL query is read from a file or stdin, so a mergePullRequest inside it cannot be inspected",
        };
      }
      return null;
    }
    // A literal query that cannot merge is not a merge site, whatever host it
    // reads from: only an actual mutation needs the host check below.
    if (!query.includes("mergePullRequest")) return null;
    if (hostnameFlag !== undefined && !DEFAULT_HOSTS.has(hostnameFlag.toLowerCase())) {
      return {
        label: "gh api graphql mergePullRequest",
        route: "api",
        cwd: "",
        unverifiable: `the request targets a non-github.com host (${hostnameFlag})`,
      };
    }
    const t: MergeTarget = { label: "gh api graphql mergePullRequest", route: "api", graphqlIncomplete: true, cwd: "" };
    let owner: string | undefined;
    let repo: string | undefined;
    let number: number | undefined;
    for (const f of fields) {
      const eq = f.indexOf("=");
      if (eq === -1) continue;
      const key = f.slice(0, eq);
      const val = f.slice(eq + 1);
      if (key === "owner") owner = val;
      else if (key === "repo") repo = val;
      else if (key === "number") {
        const n = Number(val);
        if (Number.isInteger(n) && n > 0) number = n;
      }
    }
    // mergePullRequest merges pullRequestId; owner/repo/number only describe
    // the query variables. A literal id (or a variable holding one) can name a
    // different PR than the one the variables point at, so it is checked
    // against the resolved target before the merge is allowed.
    const literal = /pullRequestId\s*:\s*"([^"]+)"/.exec(query);
    const variable = /pullRequestId\s*:\s*\$(\w+)/.exec(query);
    if (literal) t.pullRequestId = literal[1];
    else if (variable) {
      const f = fields.find((x) => x.startsWith(`${variable[1]}=`));
      if (f) t.pullRequestId = f.slice(variable[1].length + 1);
    }
    if (owner && repo && number !== undefined) {
      t.owner = owner;
      t.repoName = repo;
      t.number = number;
      t.graphqlIncomplete = false;
    }
    return t;
  }

  // REST merge: PUT/PATCH repos/{o}/{r}/pulls/{n}/merge
  if (method === "PUT" || method === "PATCH") {
    for (const p of positionals) {
      const parsed = parseRestMergeEndpoint(p);
      if (parsed) {
        return {
          label: `gh api ${p}`,
          route: "api",
          owner: parsed.owner,
          repoName: parsed.repo,
          number: parsed.number,
          cwd: "",
        };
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

