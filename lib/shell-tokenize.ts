/**
 * Shell tokenizer shared by the git guards.
 *
 * A guard sees a command as text, so it has to cut the text the way a shell
 * would before it can tell what the git call actually receives. Two shell
 * facts decide the shape of this module:
 *
 *   - A redirection is not an argument. `git checkout feat > out.txt` gives
 *     git the arguments `checkout feat`; `out.txt` is a file. Reading the
 *     file as an argument turned the branch switch into a two-path file
 *     restore, and the move went unseen.
 *   - `&` and `|` separate commands only when they stand alone. Inside
 *     `2>&1` or `>|` they belong to the redirection, so the segment must not
 *     be cut there.
 *
 * Both guards cut commands with this file, so a command is read once, the
 * same way, before either of them judges it.
 */

/** Unquoted, unescaped characters that end a shell word. */
function isWordEnd(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === ">" || ch === "<" || ch === "&";
}

/**
 * End of the shell word that starts at `start`. Quoted and escaped
 * characters belong to the word, so `>"a>b"` is one word whose value holds
 * a `>`.
 */
function wordEnd(segment: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      i++;
      continue;
    }
    if (isWordEnd(ch)) return i;
  }
  return segment.length;
}

/**
 * The redirection operators, longest first: the operator at a position is
 * the longest one that matches there (`&>>` before `&>`, `>>` before `>`).
 */
const REDIRECT_OPERATORS = [
  "&>>",
  ">&",
  "&>",
  "<<-",
  "<<<",
  ">>",
  "<&",
  "<>",
  ">|",
  "<<",
  "<",
  ">",
];

/** The redirection operator at `start`, or "" when there is none. */
function operatorAt(segment: string, start: number): string {
  for (const op of REDIRECT_OPERATORS) {
    if (segment.startsWith(op, start)) return op;
  }
  return "";
}

/**
 * Skip a redirection operator and the word it redirects to, starting at the
 * operator. The target is the next word, either attached (`>out.txt`) or
 * after blanks (`> out.txt`). Returns the index just past the target.
 */
function skipRedirection(segment: string, start: number): number {
  let i = start + operatorAt(segment, start).length;
  if (i >= segment.length) return i;
  if (segment[i] === " " || segment[i] === "\t") {
    while (i < segment.length && (segment[i] === " " || segment[i] === "\t")) i++;
    if (i >= segment.length) return i;
  }
  return wordEnd(segment, i);
}

/** Characters that end a segment on their own. */
const SEGMENT_SEPARATORS = new Set([";", "\n", "{", "}", "`"]);

/** What a character does to the segment being read. */
type SegmentEnd = "none" | "push" | "push2" | "paren";

/**
 * How the character at `i` ends the current segment. A `&` or `|` that
 * belongs to a redirection (`2>&1`, `>|`) ends nothing: it is part of the
 * redirection, not a separator between commands.
 */
function segmentEndAt(command: string, i: number): SegmentEnd {
  const ch = command[i];
  if (command.startsWith("&&", i) || command.startsWith("||", i)) return "push2";
  if (ch === "(" || ch === ")") return "paren";
  if (SEGMENT_SEPARATORS.has(ch)) return "push";
  if (ch === "|") return command[i - 1] === ">" ? "none" : "push";
  if (ch === "&") return command[i - 1] === ">" || command[i + 1] === ">" ? "none" : "push";
  return "none";
}

/**
 * Split a command line on shell separators, respecting quotes.
 * `(` and `)` are emitted as marker segments so callers can scope
 * subshell state (`cd`, checkout-then-commit) with a stack. `{`, `}`,
 * and backticks are plain separators: brace groups share the shell.
 * Note: `$(...)` inside double quotes is NOT split here — it is extracted
 * separately by `extractInnerCommands`, since single-quoted `$()` must not
 * expand while double-quoted `$()` must.
 */
export function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  const push = () => {
    const s = cur.trim();
    if (s) out.push(s);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const end = segmentEndAt(command, i);
    if (end === "push2") {
      push();
      i++;
      continue;
    }
    if (end === "paren") {
      push();
      out.push(ch);
      continue;
    }
    if (end === "push") {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/** True when a redirection operator starts at `i`. */
function isRedirectAt(segment: string, i: number): boolean {
  const ch = segment[i];
  if (ch === ">" || ch === "<") return true;
  return ch === "&" && segment[i + 1] === ">";
}

/**
 * Split one segment on whitespace, respecting quotes and backslashes, into
 * the words a shell would pass to the command. Redirections are not words:
 * the operator and the file it redirects to are dropped, so `git checkout
 * feat > out.txt` yields the arguments `checkout feat`.
 *
 * A file descriptor number in front of a redirection is dropped with it:
 * git never sees `2` in `git checkout feat 2>err`. A quoted number is an
 * argument and stays (`git checkout "2">err` checks out branch 2).
 *
 * Empty quoted strings (`cd ""`) are preserved as empty-string tokens
 * so callers can distinguish "no argument" (bare `cd` → $HOME) from
 * "empty argument" (`cd ""` → fails, cwd unchanged).
 */
export function splitTokens(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  // True once any token char (including an empty quoted pair) is seen, so
  // `""` yields one empty-string token instead of vanishing.
  let inToken = false;
  // True once the current word holds a quoted span. Quoting keeps a digit
  // word an argument instead of a file descriptor number.
  let quotedWord = false;
  const flush = (): void => {
    if (!inToken) return;
    out.push(cur);
    cur = "";
    inToken = false;
    quotedWord = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      inToken = true;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      quotedWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      inToken = true;
      cur += segment[++i];
      continue;
    }
    if (ch === " " || ch === "\t") {
      flush();
      continue;
    }
    if (isRedirectAt(segment, i)) {
      // Neither the operator nor the file descriptor number in front of it
      // reaches the command.
      if (!quotedWord && inToken && /^[0-9]+$/.test(cur)) {
        cur = "";
        inToken = false;
      } else {
        flush();
      }
      i = skipRedirection(segment, i) - 1;
      continue;
    }
    inToken = true;
    cur += ch;
  }
  flush();
  return out;
}

/**
 * Strip a `#` comment from one segment. `#` starts a comment only at the
 * start of a word (start of segment or after space/tab); quoted `#` is
 * literal. The comment runs to the end of the segment (`\n` already splits).
 */
export function stripShellComment(seg: string): string {
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || seg[i - 1] === " " || seg[i - 1] === "\t")) {
      return seg.slice(0, i).trimEnd();
    }
  }
  return seg;
}
