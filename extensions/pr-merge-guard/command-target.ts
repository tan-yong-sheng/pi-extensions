import { extractInnerCommands, splitSegments, splitTokens } from "../lib/shell-tokenize.ts";
import { SHELLS, shellPayload, unwrapPrefixes } from "../git-trunk-commit-guard.ts";

const REST_MERGE_RE = /(?:^|\/)repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge\/?$/;
const PR_URL_RE = /https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

function isQuoted(text: string, index: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < index; i++) {
    const ch = text[i];
    if (quote === null) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    } else if (ch === quote && !(quote !== "'" && text[i - 1] === "\\")) {
      quote = null;
    }
  }
  return quote !== null;
}

/**
 * True when the text before `index` holds nothing but the prefixes a shell
 * puts in front of a command: env assignments (`GH_REPO=o/r gh pr merge`),
 * wrappers (`sudo gh pr merge`), shell keywords, and the separator that
 * introduced the command.
 *
 * The old check only accepted a separator or the start of the string, so an
 * env-prefixed merge looked like an argument to something else and could not
 * be pinned — the guard then refused it as unpinnable even though it was a
 * normal merge.
 */
function commandStartAfterPrefixes(text: string, index: number): boolean {
  const prefix = text.slice(0, index);
  if (prefix.trim() === "") return true;
  // Find the last top-level separator; everything after it is this command's
  // prefix material.
  let quote: string | null = null;
  let cut = 0;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    if (quote === null) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
      if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "\n") {
        cut = i + 1;
      }
      continue;
    }
    if (ch === quote && !(quote !== "'" && prefix[i - 1] === "\\")) quote = null;
  }
  const tail = prefix.slice(cut);
  if (tail.trim() === "") return true;
  // What is left must be prefix material only: env assignments, wrappers and
  // shell keywords, with no command word of its own.
  const { rest } = unwrapPrefixes(splitTokens(tail));
  return rest.length === 0;
}

/** True when two oids name the same commit, allowing an abbreviated one. */
export function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  return short.length >= 7 && long.startsWith(short);
}

export function injectMatchHeadCommit(command: string, oid: string): string | null {
  if (!/^[0-9a-f]{7,40}$/i.test(oid)) return null;
  // A pin the command already carries is honoured, but only when it is a real
  // argument: a `--match-head-commit` inside a --body string is not one.
  const commandTokens = splitTokens(command);
  if (
    commandTokens.some(
      (t) => t === "--match-head-commit" || t.startsWith("--match-head-commit="),
    )
  ) {
    return null;
  }
  // Only a real command counts: `gh pr merge` inside a --body string or an
  // `echo` argument must not receive the flag while the merge goes unpinned.
  const matches = [...command.matchAll(/\bgh\s+pr\s+merge\b/g)].filter((m) => {
    const at = m.index ?? 0;
    return !isQuoted(command, at) && commandStartAfterPrefixes(command, at);
  });
  if (matches.length !== 1) return null;
  const match = matches[0];
  const at = (match.index ?? 0) + match[0].length;
  return `${command.slice(0, at)} --match-head-commit ${oid}${command.slice(at)}`;
}

/** Parse a GitHub PR URL into owner/repo/number, keeping the host for the host check. */
export function parsePrUrl(url: string): { owner: string; repo: string; number: number; host: string } | null {
  const m = PR_URL_RE.exec(url);
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  const host = /https?:\/\/([^/]+)\//.exec(url)?.[1] ?? "github.com";
  return { owner: m[1], repo: m[2], number, host };
}

export const DEFAULT_HOSTS = new Set(["github.com", "www.github.com"]);

/** True when a repo override (OWNER/REPO or HOST/OWNER/REPO) points at github.com. */
export function isDefaultHost(repoSpec: string): boolean {
  const parts = repoSpec.split("/").filter((p) => p.length > 0);
  if (parts.length <= 2) return true;
  return DEFAULT_HOSTS.has(parts[0].toLowerCase());
}

/** Parse a REST merge endpoint path into owner/repo/number. */
export function parseRestMergeEndpoint(endpoint: string): { owner: string; repo: string; number: number } | null {
  const m = REST_MERGE_RE.exec(endpoint);
  if (!m) return null;
  const number = Number(m[3]);
  if (!Number.isInteger(number) || number <= 0) return null;
  return { owner: m[1], repo: m[2], number };
}

