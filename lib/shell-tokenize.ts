/**
 * Shell tokenizer shared by the git guards.
 *
 * A guard sees a command as text, so it has to cut the text the way a shell
 * would before it can tell what the git call actually receives. Five shell
 * facts decide the shape of this module:
 *
 *   - A redirection is not an argument. `git checkout feat > out.txt` gives
 *     git the arguments `checkout feat`; `out.txt` is a file. Reading the
 *     file as an argument turned the branch switch into a two-path file
 *     restore, and the move went unseen.
 *   - `&` and `|` separate commands only when they stand alone. Inside
 *     `2>&1` or `>|` they belong to the redirection, so the segment must not
 *     be cut there.
 *   - A backslash escapes the character after it, and a backslash before a
 *     newline joins two lines into one command. `git checkout \<newline>feat`
 *     runs `git checkout feat`; cutting it in two missed the move.
 *   - A `#` at the start of a word begins a comment. The rest of the line is
 *     not a command, and a separator inside it is not a separator: reading
 *     `git switch main # && git switch feat` as two commands invented a move
 *     the shell never makes.
 *   - A here-document body is text, not commands. `cat <<EOF ... git checkout
 *     main ... EOF` writes a file; it does not check out `main`.
 *
 * Both guards cut commands with this file, so a command is read once, the
 * same way, before either of them judges it.
 */

/** Unquoted, unescaped characters that end a shell word. */
function isWordEnd(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === ">" || ch === "<" || ch === "&";
}

/**
 * True when a backslash inside a double-quoted span escapes the character
 * after it. POSIX gives the backslash that meaning only before `$`, a
 * backtick, `"`, `\` and a newline; before anything else it stays in the
 * word, which matters because git allows backslashes in ref names.
 */
function escapesInDoubleQuotes(next: string): boolean {
  return next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n";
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
        if (escapesInDoubleQuotes(segment[i + 1])) i++;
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

/** A here-document whose body has not been read yet. */
interface PendingHeredoc {
  delimiter: string;
  /** `<<-` lets the body and the delimiter be indented with tabs. */
  stripTabs: boolean;
}

/** Characters that end a here-document delimiter word. */
const DELIMITER_TERMINATORS = new Set([
  " ", "\t", "\n", ";", "<", ">", "&", "|", "`", "(", ")",
]);

/**
 * Read the here-document delimiter that starts at `i`, and return it with
 * the index just past it. The delimiter is a word, and it may be quoted:
 * `<<EOF`, `<<'EOF'` and `<<"EOF"` all name the same delimiter.
 */
function readHeredoc(
  command: string,
  i: number,
): { delimiter: string; stripTabs: boolean; end: number } {
  let j = i + 2;
  let stripTabs = false;
  if (command[j] === "-") {
    stripTabs = true;
    j++;
  }
  while (command[j] === " " || command[j] === "\t") j++;
  let delimiter = "";
  let quote: string | null = null;
  while (j < command.length) {
    const ch = command[j];
    if (quote !== null) {
      if (ch === quote) quote = null;
      else delimiter += ch;
      j++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      j++;
      continue;
    }
    if (DELIMITER_TERMINATORS.has(ch)) break;
    delimiter += ch;
    j++;
  }
  return { delimiter, stripTabs, end: j };
}

/**
 * Index just past the line that ends the here-document `doc`, starting the
 * search at `from`. A body that never reaches its delimiter runs to the end
 * of the command.
 */
function findHeredocEnd(command: string, from: number, doc: PendingHeredoc): number {
  let i = from;
  for (;;) {
    const end = command.indexOf("\n", i);
    const line = command.slice(i, end === -1 ? command.length : end);
    const candidate = doc.stripTabs ? line.replace(/^\t+/, "") : line;
    if (candidate.trim() === doc.delimiter) return end === -1 ? command.length : end + 1;
    if (end === -1) return command.length;
    i = end + 1;
  }
}

/**
 * Skip the bodies of the here-documents that start on the line ending just
 * before `from`. A body is text: its lines are not commands, so they are
 * not cut into segments. Returns the index just past the last delimiter
 * line.
 */
function skipHeredocBodies(command: string, from: number, docs: PendingHeredoc[]): number {
  let i = from;
  for (const doc of docs) i = findHeredocEnd(command, i, doc);
  return i;
}

/**
 * The quoted span that starts at `i`, and the index just past it. A
 * double-quoted span ends at the next quote that no backslash escapes; a
 * backslash inside it escapes only `$`, a backtick, `"`, `\` and a newline.
 * A single-quoted span ends at the next quote. The text is copied as it
 * stands; `splitTokens` reads the escapes.
 */
function quotedSpan(command: string, i: number, quote: string): { text: string; end: number } {
  let j = i + 1;
  while (j < command.length) {
    const ch = command[j];
    if (quote === '"' && ch === "\\" && j + 1 < command.length) {
      j += escapesInDoubleQuotes(command[j + 1]) ? 2 : 1;
      continue;
    }
    if (ch === quote) return { text: command.slice(i, j + 1), end: j + 1 };
    j++;
  }
  return { text: command.slice(i), end: command.length };
}

/**
 * Split a command line on shell separators, respecting quotes, escapes,
 * comments and here-documents.
 *
 * `(` and `)` are emitted as marker segments so callers can scope subshell
 * state (`cd`, checkout-then-commit) with a stack. `{`, `}`, and backticks
 * are plain separators: brace groups share the shell.
 *
 * Note: `$(...)` inside double quotes is NOT split here — it is extracted
 * separately by `extractInnerCommands`, since single-quoted `$()` must not
 * expand while double-quoted `$()` must.
 */
export function splitSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  // True when the next character starts a word. A `#` begins a comment only
  // at a word start, so `feat#x` keeps its hash and `feat # x` does not.
  let wordStart = true;
  // Here-documents whose bodies have not been read yet. Their bodies are
  // text, so the lines between the marker and the delimiter are skipped.
  let heredocs: PendingHeredoc[] = [];
  const push = (): void => {
    const s = cur.trim();
    if (s) out.push(s);
    cur = "";
    wordStart = true;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '"' || ch === "'") {
      // A quoted span is copied whole: nothing inside it separates
      // commands, and its escapes are read by splitTokens.
      const span = quotedSpan(command, i, ch);
      cur += span.text;
      i = span.end - 1;
      wordStart = false;
      continue;
    }
    if (ch === "\\") {
      const next = command[i + 1];
      if (next === undefined) {
        cur += ch;
        continue;
      }
      if (next === "\n") {
        // A backslash before a newline joins the lines into one command.
        i++;
        continue;
      }
      // The escaped character is literal: `\;` is a semicolon inside a
      // word, not a separator between commands.
      cur += ch + next;
      i++;
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      // A comment runs to the end of the line. Its text is not a command,
      // and a separator inside it does not separate commands.
      while (i < command.length && command[i] !== "\n") i++;
      // Step back so the loop's own step lands on the newline that ends
      // the comment: that newline still separates commands.
      i--;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const doc = readHeredoc(command, i);
      if (doc.delimiter.length > 0) {
        heredocs.push({ delimiter: doc.delimiter, stripTabs: doc.stripTabs });
        cur += command.slice(i, doc.end);
        i = doc.end - 1;
        wordStart = false;
        continue;
      }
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
      if (ch === "\n" && heredocs.length > 0) {
        push();
        i = skipHeredocBodies(command, i + 1, heredocs) - 1;
        heredocs = [];
        continue;
      }
      push();
      continue;
    }
    cur += ch;
    if (ch === " " || ch === "\t") wordStart = true;
    else wordStart = false;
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
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        const next = segment[i + 1];
        if (escapesInDoubleQuotes(next)) {
          if (next !== "\n") cur += next;
          i++;
          continue;
        }
        // A backslash before anything else stays in the word.
        cur += ch;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      quotedWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      const next = segment[i + 1];
      if (next === "\n") {
        // A backslash before a newline joins the lines.
        i++;
        continue;
      }
      inToken = true;
      cur += next;
      i++;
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
