import { shellQuote } from "./shell-quote.ts";
import {
  extractInnerCommands,
  redirectTail,
  splitSegments,
  splitWords,
  substitutionSpans,
} from "./shell-tokenize.ts";
import { unwrapPrefixes } from "./unwrap-prefixes.ts";

/**
 * The `rtk` extension rewrites recognised commands before this handler
 * runs, and dcg has no `rtk` wrapper rule: `rtk git push --force` parses
 * as the program `rtk` and every structured deny is missed. Rewrite only
 * the segments rtk touched — proxy passthrough and executor argv forms
 * become the inner command, `-c`/`--shell` payloads become their script
 * text — and leave every other segment byte-identical for dcg's own
 * parser. Segments joined with `;` keep every simple command dcg would
 * have seen; operators between them do not change deny matching.
 *
 * Three details keep the rewrite honest: words the shell would expand
 * (`$(…)`, `` `…` ``, `$VAR`) stay live instead of being single-quoted
 * into literals; a segment's redirection tail is re-appended because
 * tokenizing drops it; and an `rtk` inside a command substitution is
 * appended as its own segment, since the substitution executes it.
 */
/** Double-quote a word that carries a live shell expansion, keeping the
 * expansion live for dcg: `$` and backticks stay unescaped inside double
 * quotes, only `"` and `\` are escaped. Re-emitting such a word through
 * `shellQuote` would single-quote it and hide the substitution from dcg.
 *
 * A substitution body is copied byte for byte. The shell parses `$(…)` in a
 * fresh quoting context, so escaping a `"` or `\` in there changes the
 * nested command's arguments: `$(printf "%s" x)` prints `x`, but
 * `$(printf \"%s\" x)` prints `"x"`, and dcg would be judging text the
 * shell never runs. */
function liveQuote(text: string): string {
  let out = "";
  let last = 0;
  let quoted = false;
  const escape = (part: string): string => part.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const open = (): void => {
    if (!quoted) {
      out += '"';
      quoted = true;
    }
  };
  const close = (): void => {
    if (quoted) {
      out += '"';
      quoted = false;
    }
  };
  open();
  for (const span of substitutionSpans(text)) {
    // `<(…)`/`>(…)` is literal inside double quotes, so it has to sit
    // outside them; `$(…)` and backticks expand inside double quotes and
    // stay put.
    if (text[span.start] === "<" || text[span.start] === ">") {
      out += escape(text.slice(last, span.start));
      close();
      out += text.slice(span.start, span.end);
      open();
    } else {
      out += escape(text.slice(last, span.start)) + text.slice(span.start, span.end);
    }
    last = span.end;
  }
  out += escape(text.slice(last));
  close();
  return out;
}

/** A segment and the separator before it in the source. */
type SegmentWithSep = { text: string; sep: string };

/** `splitSegments` with each segment's preceding separator (`|`, `&&`, ...). */
function splitWithSeps(command: string): SegmentWithSep[] {
  const seps: string[] = [];
  return splitSegments(command, seps).map((text, i) => ({ text, sep: seps[i] ?? "" }));
}

/** Join rewritten segments back into one command line. `splitSegments`
 * emits bare `(` and `)` as marker segments for subshells and process
 * substitutions; a `;` next to a marker (`( ; cmd ; )`, `cat < ; ( …`)
 * is invalid shell, so markers hug their neighbour — and a `(` right
 * after a `<`/`>` redirect operator — with a space instead.
 *
 * A `(` directly after `<`/`>` is process substitution, not a redirect
 * whose target is a subshell: `<(`/`>(` is one token, and a space there
 * makes bash reject the line (`echo < ( cmd )`) or changes what runs.
 * The matching `)` must hug back for the same reason. */
function joinSegments(segments: SegmentWithSep[]): string {
  const explicitSep = (sep: string): string | undefined => {
    if (["|", "|&", "&&", "||", "&"].includes(sep)) return ` ${sep} `;
    if (sep === ";") return " ; ";
    if (sep === "\n") return " ; ";
    return undefined;
  };
  let out = "";
  let prev = "";
  // One entry per open paren: true when it opened a process substitution.
  const hugClose: boolean[] = [];
  segments.forEach((seg, idx) => {
    const text = seg.text;
    if (idx === 0) {
      out = text;
      prev = text;
      return;
    }
    if (text === "(") {
      const hug = /[<>]$/.test(prev);
      hugClose.push(hug);
      out += (explicitSep(seg.sep) ?? (hug ? "" : " ")) + text;
    } else if (text === ")") {
      out += (hugClose.pop() === true ? "" : " ") + text;
    } else {
      // Keep a real pipe/and/or separator: flattening it to `;` turns
      // `git status | sh` into `git status ; sh`, which dcg allows.
      const sep = explicitSep(seg.sep) ?? (prev === "(" || /[<>]$/.test(prev) ? " " : " ; ");
      out += sep + text;
    }
    prev = text;
  });
  return out;
}

export function dcgInput(command: string): string {
  let changed = false;
  const out: SegmentWithSep[] = [];

  /** Rewrite one segment, returning the segment(s) dcg should see. A
   * `-c`/`--shell` payload is a script, so it is split into its own
   * commands and each one rewritten: re-tokenizing the whole payload as a
   * single word list turns its `;` into an argument
   * (`echo one ; git push` became `echo one ';' git push`), which hides
   * every command after the first from dcg.
   *
   * A multi-command payload is wrapped in a brace group before the outer
   * segment's redirections are re-appended, so `> log` still applies to the
   * whole script and not only to its last command. */
  const rewrite = (seg: SegmentWithSep): SegmentWithSep[] => {
    let current = seg.text;
    let segChanged = false;
    // Redirections dropped by each descent: the outer segment's tail, then
    // the payload's own tail. Both still apply to what finally runs, so
    // they are re-appended together.
    const tails: string[] = [];
    const withTails = (text: string): string => {
      const tail = tails.filter((t) => t !== "").join(" ");
      return tail === "" ? text : `${text} ${tail}`;
    };
    for (;;) {
      const words = splitWords(current);
      const unwrapped = unwrapPrefixes(words.map((w) => w.text));
      if (!unwrapped.rtk) break;
      changed = true;
      segChanged = true;
      const scan = unwrapped.scans[0];
      if (scan !== undefined) {
        const parts = splitWithSeps(scan);
        if (parts.length > 1) {
          const inner = parts.flatMap((part) => rewrite(part));
          const tail = redirectTail(current);
          if (tail !== "") tails.push(tail);
          // One command per line: a part ending in `# comment` must not
          // comment out the closing `; }`, and a here-doc body keeps its
          // own lines. Inside the group the parts are joined with the same
          // marker-aware rule as top-level segments, so a process
          // substitution in the payload stays valid shell.
          return [{ text: withTails(`{\n${joinSegments(inner)}\n}`), sep: seg.sep }];
        }
        if (scan === current) break; // no progress: stop instead of looping
        const outerTail = redirectTail(current);
        if (outerTail !== "") tails.push(outerTail);
        current = scan;
        continue;
      }
      if (unwrapped.rest.length === 0) {
        current = ":"; // help/version: runs nothing
        continue;
      }
      // `rest` is always a suffix of the token list, so the words' expands
      // flags line up with it: a word the shell would expand stays live
      // instead of being single-quoted into a literal.
      const k = words.length - unwrapped.rest.length;
      const aligned =
        k >= 0 && unwrapped.rest.every((t, idx) => t === words[k + idx].text);
      const before = current;
      current = unwrapped.rest
        .map((t, idx) =>
          aligned && words[k + idx].expands ? liveQuote(t) : shellQuote(t),
        )
        .join(" ");
      // Token rebuilds drop redirections; put this level's own tail back
      // (the payload's redirects, not just the outer segment's).
      const ownTail = redirectTail(before);
      if (ownTail !== "") tails.push(ownTail);
    }
    if (!segChanged) return [{ text: seg.text, sep: seg.sep }];
    return [{ text: withTails(current), sep: seg.sep }];
  };

  for (const seg of splitWithSeps(command)) out.push(...rewrite(seg));
  // A substitution runs its command even when the outer word is quoted, so
  // an rtk inside `$(…)`/backticks still executes: rewrite those inner
  // commands too and append them as extra segments for dcg to judge.
  const extras: SegmentWithSep[] = [];
  for (const seg of out) {
    for (const inner of extractInnerCommands(seg.text)) {
      const rewritten = dcgInput(inner);
      if (rewritten !== inner) extras.push({ text: rewritten, sep: ";" });
    }
  }
  if (!changed && extras.length === 0) return command;
  return joinSegments([...out, ...extras]);
}

