import { consumerCommandWord } from "./heredoc-consumer.ts";
import { isAssignment } from "./shell-command-name.ts";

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
 *     main ... EOF` writes a file; it does not check out `main`. The one
 *     exception is a command substitution inside an unquoted body: the body
 *     is expanded, so `cat <<EOF ... $(git checkout main) ... EOF` runs the
 *     inner command.
 *   - A command substitution is one word. `git checkout >$(echo out) main`
 *     checks out `main`: the substitution is the redirect target, not an
 *     argument, and the space inside it does not end a word.
 *
 * Both guards cut commands with this file, so a command is read once, the
 * same way, before either of them judges it.
 */

/** Unquoted, unescaped characters that end a shell word. */
function isWordEnd(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === ">" || ch === "<" || ch === "&";
}

/**
 * Characters that delimit a token. A brace is a reserved word only when it
 * stands alone between two of them, so this set decides whether a brace
 * opens or closes a group or belongs to a word.
 */
function isTokenDelimiter(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "(" ||
    ch === ")" ||
    ch === "<" ||
    ch === ">"
  );
}

/** True when the character at `index` is escaped: an odd run of backslashes
 * immediately before it. `a\ 2>out` has an escaped blank, so the `2` is part
 * of the word `a 2` and the `>` is a plain stdout redirect, not `2>`. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k--) backslashes++;
  return backslashes % 2 === 1;
}

/**
 * Capture `(...)` starting after `$(`, returning inner text and end index.
 * The closing parenthesis is the one that matches the opening one, so a
 * nested substitution or a parenthesis in a quoted string does not end it
 * early.
 *
 * A comment inside the substitution hides what follows it: `#` at the start
 * of a word runs to the end of the line, and a `)` inside that comment is
 * text, not the end of the substitution. A backtick substitution is one
 * unit too, so a `)` inside it does not end this one either.
 */
export function captureParen(seg: string, start: number): { text: string; end: number } | null {
  let depth = 1;
  let quote: string | null = null;
  // True at the start of a word, which is where a `#` begins a comment.
  let wordStart = true;
  // True while inside `${...}`: a parameter expansion keeps its own braces
  // balanced, and a `)` in its default value (`${x:-)}`) is that value, not
  // the close of an enclosing `$()`. Nesting is tracked because an
  // expansion may hold another one (`${a:-${b:-)}}`).
  let braceDepth = 0;
  // The here-document bodies this span has queued and not yet consumed. A
  // `)` in a body is text the shell will not act on, so the body is skipped
  // rather than counted as this substitution's close. Each entry keeps the
  // `<<-` flag, because a tab-stripping operator matches a body line whose
  // leading tabs were removed, and an empty delimiter is a valid one that
  // ends at the first blank line.
  const heredocQueue: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let j = start; j < seg.length; j++) {
    const ch = seg[j];
    if (quote) {
      // A backslash escapes the next character inside double quotes only.
      // Inside single quotes it is literal, so `'\''` closes the span at
      // the quote, not after the backslash.
      if (ch === "\\" && quote === '"' && j + 1 < seg.length) {
        j++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      continue;
    }
    // Inside `${...}`: only the matching `}` ends it, and a `)` is part of
    // the expansion's text.
    if (braceDepth > 0) {
      if (ch === "\\" && j + 1 < seg.length) {
        j += 2;
        continue;
      }
      if (ch === "$" && seg[j + 1] === "{") {
        braceDepth++;
        j++;
        continue;
      }
      // A bare `{` is word content, not a nested parameter expansion: only
      // `${` opens one, so `${x:-{}` closes at its single `}` instead of
      // leaving the depth one too high and swallowing an enclosing `)`.
      if (ch === '}') {
        braceDepth--;
        wordStart = false;
        continue;
      }
      wordStart = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      wordStart = false;
      continue;
    }
    if (ch === "\\" && j + 1 < seg.length) {
      j++;
      wordStart = false;
      continue;
    }
    // A backtick substitution is one unit: a `)` inside it belongs to the
    // nested shell, not to this parenthesis.
    if (ch === "`") {
      const end = backtickEnd(seg, j);
      if (end > j) {
        j = end - 1;
        wordStart = false;
        continue;
      }
    }
    if (ch === "$" && seg[j + 1] === "(") {
      // `$((...))` arithmetic is balanced the same way the command
      // substitution is: a `)` inside it belongs to the arithmetic.
      if (seg[j + 2] === "(") {
        const end = substitutionEnd(seg, j);
        if (end > j) {
          j = end - 1;
          wordStart = false;
          continue;
        }
      }
      depth++;
      j++;
      wordStart = false;
      continue;
    }
    if (ch === "(") {
      depth++;
      wordStart = false;
      continue;
    }
    if (ch === "$" && seg[j + 1] === "{") {
      braceDepth = 1;
      j++;
      wordStart = false;
      continue;
    }
    // A here-document operator queues the delimiter its body ends at. The
    // operator starts a new word, so the `#` rule below already ran.
    if (ch === "<" && seg[j + 1] === "<") {
      const op = seg[j + 2] === "<" ? "<<<" : (seg[j + 2] === "-" ? "<<-" : "<<");
      if (op === "<<<") {
        // A here-string has no body: skip its quoted or bare word.
        j += 2;
        let k = j + 1;
        while (k < seg.length && (seg[k] === ' ' || seg[k] === '\t')) k++;
        j = k - 1;
        wordStart = false;
        continue;
      }
      let k = j + op.length;
      while (k < seg.length && (seg[k] === ' ' || seg[k] === '\t')) k++;
      let delim = "";
      let dquote: string | null = null;
      while (k < seg.length) {
        const dc = seg[k];
        if (dquote) {
          if (dc === '\\' && dquote === '"' && k + 1 < seg.length) {
            delim += seg[k + 1];
            k += 2;
            continue;
          }
          if (dc === dquote) dquote = null;
          else delim += dc;
          k++;
          continue;
        }
        if (dc === '"' || dc === "'") {
          dquote = dc;
          k++;
          continue;
        }
        if (dc === '\\' && k + 1 < seg.length) {
          delim += seg[k + 1];
          k += 2;
          continue;
        }
        if (dc === '\\') {
          delim += dc;
          k++;
          continue;
        }
        if (isTokenDelimiter(dc)) break;
        delim += dc;
        k++;
      }
      // An empty delimiter is valid and ends at the first blank line, so it
      // is queued like any other rather than dropped: a dropped one leaves
      // the body's parentheses to close the substitution early.
      let sawDelim = false;
      for (let m = k - op.length; m < seg.length; m++) {
        if (seg[m] === ' ' || seg[m] === '\t') continue;
        sawDelim = true;
        break;
      }
      if (sawDelim) {
        heredocQueue.push({ delimiter: delim, stripTabs: op === "<<-" });
      }
      j = k - 1;
      wordStart = false;
      continue;
    }
    if (ch === ")") {
      depth--;
      if (depth === 0) return { text: seg.slice(start, j), end: j + 1 };
      wordStart = false;
      continue;
    }
    if (ch === "#" && wordStart) {
      // The comment runs to the end of the line. Its parentheses are text.
      while (j < seg.length && seg[j] !== "\n") j++;
      wordStart = true;
      continue;
    }
    if (isTokenDelimiter(ch)) {
      wordStart = true;
      // A newline ends the command line, so a queued here-document body
      // starts here. Its lines are text until a line holds only the
      // delimiter, so a `)` among them is not this substitution's close.
      if (ch === "\n" && heredocQueue.length > 0) {
        j = skipHeredocBody(seg, j + 1, heredocQueue);
      }
      continue;
    }
    wordStart = false;
  }
  return null;
}

/**
 * Index of the newline that ends the last here-document body starting at or
 * after `bodyStart`, or the length of `seg` when the bodies run to the end.
 *
 * Each queued delimiter ends the next line whose only content is that
 * delimiter, so a `)` or a `$(` among the body's lines is text rather than
 * syntax. `bodyStart` is the index of the first character after the newline
 * that ends the command line.
 */
function skipHeredocBody(
  seg: string,
  bodyStart: number,
  queue: Array<{ delimiter: string; stripTabs: boolean }>,
): number {
  let i = bodyStart;
  for (const entry of queue) {
    while (i < seg.length) {
      const lineEnd = seg.indexOf("\n", i);
      const line = (lineEnd === -1 ? seg.slice(i) : seg.slice(i, lineEnd));
      // `<<-` strips leading tabs from the body line before the delimiter is
      // compared, so an indented terminator still ends the body.
      const compare = entry.stripTabs ? line.replace(/^\t+/, "") : line;
      if (compare === entry.delimiter) {
        i = lineEnd === -1 ? seg.length : lineEnd + 1;
        break;
      }
      if (lineEnd === -1) return seg.length;
      i = lineEnd + 1;
    }
  }
  return i;
}

/**
 * Index just past the command substitution that starts at `start`, or -1
 * when the text holds no balanced one. `$((...))` arithmetic is balanced
 * the same way: it is not a command, but cutting it in half would split
 * the segment it sits in.
 */
function substitutionEnd(text: string, start: number): number {
  if (text[start + 1] !== "(") return -1;
  const cap = captureParen(text, start + 2);
  return cap === null ? -1 : cap.end;
}

/**
 * Index just past the backtick substitution that starts at `start`, or -1
 * when no closing backtick follows.
 */
function backtickEnd(text: string, start: number): number {
  for (let j = start + 1; j < text.length; j++) {
    if (text[j] === "\\") {
      j++;
      continue;
    }
    if (text[j] === "`") return j + 1;
  }
  return -1;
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
    // A substitution is one word: the space inside `$(echo out)` does not
    // end it, so the whole substitution is the redirect target.
    if (ch === "$" && segment[i + 1] === "(") {
      const end = substitutionEnd(segment, i);
      if (end > i) {
        i = end - 1;
        continue;
      }
    }
    if (ch === "`") {
      const end = backtickEnd(segment, i);
      if (end > i) {
        i = end - 1;
        continue;
      }
    }
    // A process substitution is one word too, so `cmd > >(proc)` keeps
    // the whole `>(proc)` as the redirect target.
    if (
      (ch === "<" || ch === ">") &&
      segment[i + 1] === "(" &&
      segment[i - 1] !== ch
    ) {
      const cap = captureParen(segment, i + 2);
      if (cap !== null) {
        i = cap.end - 1;
        continue;
      }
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
const SEGMENT_SEPARATORS = new Set([";", "\n", "`"]);

/** What a character does to the segment being read. */
type SegmentEnd = "none" | "push" | "push2" | "paren";

/**
 * How the character at `i` ends the current segment. A `&` or `|` that
 * belongs to a redirection (`2>&1`, `>|`) ends nothing: it is part of the
 * redirection, not a separator between commands.
 */
function segmentEndAt(command: string, i: number): SegmentEnd {
  const ch = command[i];
  if (command.startsWith("|&", i) && command[i - 1] !== ">") return "push2";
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
  /**
   * True when the delimiter word was quoted. A quoted delimiter makes the
   * body literal: nothing in it is expanded. An unquoted one expands the
   * body, so a command substitution inside it runs.
   */
  quoted: boolean;
  /**
   * True when the command this here-document feeds executes its standard
   * input — a shell (`bash`, `sh`, `dash`, `zsh`) does. The body then runs
   * as commands whether or not the delimiter was quoted: quoting only
   * decides whether the outer shell expands the body, not whether the
   * command reading it executes it.
   */
  feedsInterpreter: boolean;
}

/**
 * Commands whose standard input is executed as shell input. A here-document
 * feeding one of them is a command, not data, so its body has to be scanned
 * even when the delimiter was quoted and no expansion happened. `rtk` is in
 * the set: `rtk bypass bash <<EOF` still feeds the body to bash.
 */
const STDIN_INTERPRETERS = new Set([
  "bash", "sh", "dash", "zsh", "ksh", "csh", "tcsh", "ash",
]);

/**
 * Length of the command separator that starts at `i`, or 0 when none does.
 *
 * A `&` inside a redirection (`2>&1`, `&>out`) belongs to that redirection,
 * not to a background operator, and a `|` after `>` belongs to `>|`. Both
 * must not split the command they sit in - otherwise `bash > out.txt 2>&1
 * <<'EOF'` reads as if the last command were `1`, and the shell that receives
 * the here-document is never found.
 */
function separatorLengthAt(s: string, i: number): number {
  if (s.startsWith("|&", i) && s[i - 1] !== ">") return 2;
  if (s.startsWith("&&", i) || s.startsWith("||", i)) return 2;
  const ch = s[i];
  if (ch === ";" || ch === "\n") return 1;
  if (ch === "|" && s[i - 1] !== ">") return 1;
  if (ch === "&" && s[i - 1] !== ">" && s[i + 1] !== ">") return 1;
  return 0;
}

/**
 * The command word that receives a here-document or here-string written in
 * `prefix` - the segment text before the operator - or "" when it holds
 * none.
 *
 * The last command of the prefix wins, because the redirection attaches to
 * it: `bash <<EOF` feeds `bash`, `cat > out.txt <<EOF` feeds `cat`, and
 * `a | sh <<EOF` feeds `sh`. Leading `NAME=value` assignments and the
 * words belonging to an earlier redirection are skipped, so `GIT_DIR=x bash
 * > f <<EOF` still reads `bash`.
 */
function heredocCommandWord(prefix: string): string {
  // Cut the prefix into commands, then read the first word of the last
  // one. Quoted spans and escapes are skipped whole: a `;` inside
  // `rtk run -c 'bash; cat'` separates nothing.
  const commands: string[] = [];
  let start = 0;
  let i = 0;
  while (i < prefix.length) {
    const ch = prefix[i];
    if (ch === '"' || ch === "'") {
      i = quotedSpan(prefix, i, ch).end;
      continue;
    }
    if (ch === "\\" && i + 1 < prefix.length) {
      i += 2;
      continue;
    }
    const sep = separatorLengthAt(prefix, i);
    if (sep === 0) {
      i++;
      continue;
    }
    commands.push(prefix.slice(start, i));
    i += sep;
    start = i;
  }
  commands.push(prefix.slice(start));
  const words = splitWords(commands[commands.length - 1] ?? "");
  // The reader can sit behind a prefix (`sudo bash`, `rtk bypass bash`),
  // so the prefix is unwrapped before the command is named. splitWords
  // decodes quotes and drops redirections, so `env -S 'bash foo'` and
  // `taskset -c 0 bash` reach the consumer parser as real words.
  return consumerCommandWord(words);
}


/** True for a `NAME=value` assignment word, which never names a command. */
function isEnvAssignmentWord(word: string): boolean {
  return isAssignment(word);
}

/** Characters that end a here-document delimiter word. */
const DELIMITER_TERMINATORS = new Set([
  " ", "\t", "\n", ";", "<", ">", "&", "|", "`", "(", ")",
]);

/**
 * Read the here-document delimiter that starts at `i`, and return it with
 * the index just past it. The delimiter is a word, and it may be quoted:
 * `<<EOF`, `<<'EOF'` and `<<"EOF"` all name the same delimiter, and a
 * backslash quotes the character after it, so `<<\EOF` names `EOF` too.
 * Any quote in the word makes the body literal.
 */
function readHeredoc(
  command: string,
  i: number,
): { delimiter: string; stripTabs: boolean; quoted: boolean; end: number } {
  let j = i + 2;
  let stripTabs = false;
  if (command[j] === "-") {
    stripTabs = true;
    j++;
  }
  while (command[j] === " " || command[j] === "\t") j++;
  let delimiter = "";
  let quoted = false;
  let quote: string | null = null;
  while (j < command.length) {
    const ch = command[j];
    if (quote === '"' && ch === "\\" && j + 1 < command.length) {
      // Inside double quotes a backslash escapes `$`, a backtick, a quote
      // and a backslash; before anything else it stays in the word. The
      // delimiter is the word with its quotes removed, so `<<"E\$"` names
      // the delimiter `E$` — and a body that ends at `E$` ends there for
      // the shell too.
      const next = command[j + 1];
      delimiter += escapesInDoubleQuotes(next) ? next : ch;
      j += escapesInDoubleQuotes(next) ? 2 : 1;
      continue;
    }
    if (quote === null && ch === "\\" && j + 1 < command.length) {
      // Outside quotes a backslash quotes the character after it.
      // A backslash-escaped character makes the delimiter quoted too,
      // which disables expansion in the here-document body.
      delimiter += command[j + 1];
      quoted = true;
      j += 2;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else delimiter += ch;
      j++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      j++;
      continue;
    }
    if (DELIMITER_TERMINATORS.has(ch)) break;
    delimiter += ch;
    j++;
  }
  return { delimiter, stripTabs, quoted, end: j };
}

/**
 * Index just past the line that ends the here-document `doc`, starting the
 * search at `from`. The delimiter must match the line exactly: ` EOF ` is
 * body text, not the end of the body. Only `<<-` lets the line be indented
 * with tabs, and only tabs. A body that never reaches its delimiter runs to
 * the end of the command. Returns the start of the delimiter line and the
 * index just past it.
 */
function findHeredocEnd(
  command: string,
  from: number,
  doc: PendingHeredoc,
): { bodyEnd: number; end: number } {
  let i = from;
  for (;;) {
    const end = command.indexOf("\n", i);
    const line = command.slice(i, end === -1 ? command.length : end);
    const candidate = doc.stripTabs ? line.replace(/^\t+/, "") : line;
    if (candidate === doc.delimiter) {
      return { bodyEnd: i, end: end === -1 ? command.length : end + 1 };
    }
    if (end === -1) return { bodyEnd: command.length, end: command.length };
    i = end + 1;
  }
}

/**
 * Skip the bodies of the here-documents that start on the line ending just
 * before `from`. A body is text, so its lines are not commands and are not
 * cut into segments. An unquoted body is expanded, though, so a command
 * substitution inside it runs; those inner commands are returned so the
 * caller can scan them.
 */
function skipHeredocBodies(
  command: string,
  from: number,
  docs: PendingHeredoc[],
): { end: number; inners: string[] } {
  let i = from;
  const inners: string[] = [];
  for (const doc of docs) {
    const bodyStart = i;
    const found = findHeredocEnd(command, i, doc);
    // An unquoted body is expanded by the outer shell, so a command
    // substitution inside it runs there. A quoted one is not expanded, so
    // only the command reading it can run the text — and when that command
    // is a shell, the whole body is commands it executes. Both cases make
    // the body worth scanning; only a body delivered to a file or a filter
    // (`cat > out.txt <<'EOF'`) is inert data.
    const body = command.slice(bodyStart, found.bodyEnd);
    if (!doc.quoted || doc.feedsInterpreter) {
      inners.push(...extractInnerCommands(body, { quotesAreLiteral: true }));
      if (doc.feedsInterpreter) {
        // The body is the interpreter's program, so each command in it runs.
        // The body is re-split the way the interpreter splits it, so a line
        // holding a separator (`echo a; git switch feat`, a pipe, `&&`) has
        // its later command judged too, and a nested here-document inside
        // the body is skipped the same way the interpreter skips it.
        inners.push(...splitSegments(body));
      }
    }
    i = found.end;
  }
  return { end: i, inners };
}

/** How the text of a here-document body or a segment is read. */
export interface InnerCommandOptions {
  /**
   * True when the text is a here-document body: the quotes in it are
   * literal text, so a command substitution runs whether or not it sits
   * between quote marks.
   */
  quotesAreLiteral?: boolean;
}

/**
 * True when a backslash inside a backtick substitution escapes the
 * character after it. POSIX gives it that meaning only before `$`, a
 * backtick and `\`; before anything else the backslash stays, which
 * matters because `\;` inside a backtick is an escaped semicolon and does
 * not separate commands.
 */
function escapesInBackticks(next: string): boolean {
  return next === "$" || next === "`" || next === "\\";
}

/**
 * The inner text of the substitution that starts at `i`, and the index just
 * past it. A backtick substitution and `$(...)` both run commands; `$((...))`
 * arithmetic and `${...}` expansion do not, and return null.
 */
function substitutionAt(text: string, i: number): { text: string; end: number } | null {
  if (text[i] === "`") {
    let j = i + 1;
    let buf = "";
    while (j < text.length) {
      if (text[j] === "\\" && j + 1 < text.length && escapesInBackticks(text[j + 1])) {
        buf += text[j + 1];
        j += 2;
        continue;
      }
      if (text[j] === "`") return { text: buf, end: j + 1 };
      buf += text[j];
      j++;
    }
    return null;
  }
  if (text[i] === "$" && text[i + 1] === "(") {
    if (text[i + 2] === "(") return null; // arithmetic, not a command
    return captureParen(text, i + 2);
  }
  // Process substitution `<(…)`/`>(…)` runs a command too. A doubled
  // operator (`<<(`, `>>(`) is a here-document/append redirect, not this.
  if (
    (text[i] === "<" || text[i] === ">") &&
    text[i + 1] === "(" &&
    text[i - 1] !== text[i]
  ) {
    return captureParen(text, i + 2);
  }
  return null;
}

/**
 * The byte range of every `$(...)` and backtick substitution in a word's
 * text. Callers that must re-quote a word use this to leave a substitution
 * body byte-identical: inside `$(…)` the shell starts a fresh quoting
 * context, so an escape added there changes the nested command's arguments
 * (`"$(printf \"%s\" x)"` runs a different printf than
 * `$(printf "%s" x)`).
 */
export function substitutionSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let i = 0;
  while (i < text.length) {
    // `text` is a decoded word: its backslashes are literal characters, not
    // shell escapes (an escaped `$` never reaches here with `expands` set).
    // Skipping the character after a backslash would hide a live `$(...)`
    // that the shell really runs, e.g. `"\\"$(cmd)` decodes to `\$(cmd)`.
    const sub = substitutionAt(text, i);
    if (sub) {
      spans.push({ start: i, end: sub.end });
      i = sub.end;
      continue;
    }
    i++;
  }
  return spans;
}

/**
 * Inner commands from `$(...)` and backticks. Found unquoted AND inside
 * double quotes (both execute); single-quoted forms are literal and ignored
 * unless the quotes are literal text (a here-document body), where every
 * substitution runs. `$((...))` arithmetic and `${...}` expansion are not
 * commands. Shared by both guards, which scan the same inner commands for
 * moves.
 */
export function extractInnerCommands(
  seg: string,
  options: InnerCommandOptions = {},
): string[] {
  const literalQuotes = options.quotesAreLiteral === true;
  const inners: string[] = [];
  let quote: string | null = null;
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < seg.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        quote = null;
        i++;
        continue;
      }
      const sub = substitutionAt(seg, i);
      if (sub !== null) {
        inners.push(sub.text);
        i = sub.end;
        continue;
      }
      i++;
      continue;
    }
    if (!literalQuotes && (ch === "'" || ch === '"')) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < seg.length) {
      i += 2;
      continue;
    }
    const sub = substitutionAt(seg, i);
    if (sub !== null) {
      inners.push(sub.text);
      i = sub.end;
      continue;
    }
    if (ch === "$" && seg[i + 1] === "(" && seg[i + 2] === "(") {
      // Arithmetic is not a command, but a command substitution inside it
      // runs, so only the arithmetic marker is skipped.
      i += 3;
      continue;
    }
    i++;
  }
  return inners;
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
/** A segment with the separator that preceded it in the source. */
export function splitSegments(command: string, seps?: string[]): string[] {
  const out: string[] = [];
  let cur = "";
  // The separator before the next emitted segment, reported in `seps`.
  let pendingSep = "";
  // True when the next character starts a word. A `#` begins a comment only
  // at a word start, so `feat#x` keeps its hash and `feat # x` does not.
  let wordStart = true;
  // Here-documents whose bodies have not been read yet. Their bodies are
  // text, so the lines between the marker and the delimiter are skipped.
  let heredocs: PendingHeredoc[] = [];
  const push = (): void => {
    const s = cur.trim();
    if (s) {
      out.push(s);
      seps?.push(pendingSep);
    }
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
      // The body runs only when the command reading it executes its stdin.
      // `bash <<'EOF'` runs the body; `cat > out.txt <<'EOF'` writes it to a
      // file. Without this the body of a quoted here-document was dropped
      // entirely, and `bash <<'EOF'\ngit switch feat\nEOF` moved HEAD with
      // the guard seeing no move at all.
      const feeds = STDIN_INTERPRETERS.has(heredocCommandWord(cur));
      heredocs.push({
        delimiter: doc.delimiter,
        stripTabs: doc.stripTabs,
        quoted: doc.quoted,
        feedsInterpreter: feeds,
      });
      cur += command.slice(i, doc.end);
      i = doc.end - 1;
      wordStart = false;
      continue;
    }
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] === "<") {
      // A here-string feeds its word to the command's stdin. A shell
      // receiving one executes it, so `bash <<< 'git switch feat'` is the
      // same move as `bash -c 'git switch feat'`.
      if (STDIN_INTERPRETERS.has(heredocCommandWord(cur))) {
        let k = i + 3;
        while (k < command.length && (command[k] === " " || command[k] === "\t")) k++;
        const target = wordEnd(command, k);
        // The word is one shell word, so it has to be unquoted before it
        // can be scanned: as a segment `'git switch feat'` is a single
        // argument whose base name is the whole string, not `git`.
        const value = splitTokens(command.slice(k, target))[0];
        if (value !== undefined && value.length > 0) {
          out.push(value);
          seps?.push(";");
        }
        i = target - 1;
        wordStart = false;
        continue;
      }
      // Not an interpreter: the word is stdin data, not commands. The
      // operator falls through so the redirection is kept in the segment
      // and `splitTokens` drops it with its target.
      i += 2;
      cur += "<<";
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      // A command substitution is one unit: the parentheses inside it do
      // not open or close a subshell.
      const end = substitutionEnd(command, i);
      if (end > i) {
        cur += command.slice(i, end);
        i = end - 1;
        wordStart = false;
        continue;
      }
    }
    if ((ch === "<" || ch === ">") && command[i + 1] === "(") {
      // Process substitution `<(…)`/`>(…)` is one unit too: the `(` does not
      // open a subshell, and splitting there turned `cat <(printf x) file`
      // into pieces the rewrite rejoined with `;`.
      const cap = captureParen(command, i + 2);
      if (cap !== null) {
        cur += command.slice(i, cap.end);
        i = cap.end - 1;
        wordStart = false;
        continue;
      }
    }
    if (ch === "`") {
      // A backtick substitution is one unit too.
      const end = backtickEnd(command, i);
      if (end > i) {
        cur += command.slice(i, end);
        i = end - 1;
        wordStart = false;
        continue;
      }
    }
    if (ch === "{" || ch === "}") {
      // A brace is a reserved word only when it stands alone as a token.
      // POSIX recognises `{` and `}` as reserved words only when they are
      // separate tokens, and a shell needs a blank after `{`. Git allows
      // braces in ref names, so `git switch {variant}` is one command with
      // one branch name, not a group.
      const before = i === 0 ? " " : command[i - 1];
      const after = i + 1 >= command.length ? " " : command[i + 1];
      if (isTokenDelimiter(before) && isTokenDelimiter(after)) {
        push();
        if (ch === "}") pendingSep = "";
        continue;
      }
    }
    const end = segmentEndAt(command, i);
    if (end === "push2") {
      push();
      pendingSep = command.slice(i, i + 2);
      i++;
      continue;
    }
    if (end === "paren") {
      push();
      out.push(ch);
      seps?.push(pendingSep);
      pendingSep = "";
      continue;
    }
    if (end === "push") {
      if (ch === "\n" && heredocs.length > 0) {
        push();
        const skipped = skipHeredocBodies(command, i + 1, heredocs);
        // An unquoted body is expanded, so the substitutions inside it run.
        out.push(...skipped.inners);
        seps?.push(...skipped.inners.map(() => ";"));
        i = skipped.end - 1;
        heredocs = [];
        pendingSep = "\n";
        continue;
      }
      push();
      pendingSep = ch;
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
export interface ShellWord {
  /** The word with its quotes and escapes removed, as the command receives it. */
  text: string;
  /** True when the shell would expand part of the word: an unescaped `$(...)`,
   * `` `...` ``, or `$VAR` in unquoted or double-quoted text. Single-quoted and
   * backslash-escaped dollars stay literal. */
  expands: boolean;
}

/** Like {@link splitTokens}, but reports whether each word carries a shell
 * expansion, so a caller can tell a real substitution from literal text that
 * happens to contain a dollar sign. */
export function splitWords(segment: string): ShellWord[] {
  const out: ShellWord[] = [];
  let cur = "";
  let curExpands = false;
  let quote: string | null = null;
  // True once any token char (including an empty quoted pair) is seen, so
  // `""` yields one empty-string token instead of vanishing.
  let inToken = false;
  // True once the current word holds a quoted span. Quoting keeps a digit
  // word an argument instead of a file descriptor number.
  let quotedWord = false;
  const flush = (): void => {
    if (!inToken) return;
    out.push({ text: cur, expands: curExpands });
    cur = "";
    curExpands = false;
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
      // Inside double quotes a dollar still expands; inside single quotes it
      // is literal text, so only the double-quoted branch marks it.
      if (quote === '"' && expandsAt(segment, i)) curExpands = true;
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
      // An escaped character is literal, so the word is an argument and
      // not a file descriptor number: `git checkout \2>err` checks out the
      // branch named `2`.
      quotedWord = true;
      cur += next;
      i++;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      // A substitution is one word: the space inside it does not split it.
      const end = substitutionEnd(segment, i);
      if (end > i) {
        inToken = true;
        curExpands = true;
        cur += segment.slice(i, end);
        i = end - 1;
        continue;
      }
    }
    if (ch === "`") {
      const end = backtickEnd(segment, i);
      if (end > i) {
        inToken = true;
        curExpands = true;
        cur += segment.slice(i, end);
        i = end - 1;
        continue;
      }
    }
    if ((ch === "<" || ch === ">") && segment[i + 1] === "(") {
      // Process substitution `<(…)`/`>(…)` is one word, like `$(…)`: the
      // space inside it does not split it and the `(` is not a subshell.
      const cap = captureParen(segment, i + 2);
      if (cap !== null) {
        inToken = true;
        curExpands = true;
        cur += segment.slice(i, cap.end);
        i = cap.end - 1;
        continue;
      }
    }
    if (ch === "$" && expandsAt(segment, i)) curExpands = true;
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
 * The words of one segment with quotes and escapes removed. Use
 * {@link splitWords} when the caller also needs to know whether a word holds a
 * shell expansion.
 */
export function splitTokens(segment: string): string[] {
  return splitWords(segment).map((word) => word.text);
}

/** True when a dollar or backtick at `i` would be expanded by the shell: `$(`
 * or `${`, a `$NAME`, or a backtick. An escaped `\$` never reaches here. */
function expandsAt(segment: string, i: number): boolean {
  const next = segment[i + 1] ?? "";
  if (segment[i] === "`") return true;
  if (segment[i] !== "$") return false;
  // `$(`, `${` and `$NAME` are the obvious forms; the special parameters
  // (`$?`, `$#`, `$$`, `$!`, `$*`, `$@`, `$-`, `$0`–`$9`) expand too and
  // must not be treated as literal text.
  return (
    next === "(" ||
    next === "{" ||
    /[A-Za-z_]/.test(next) ||
    /[?*#@$!\-0-9]/.test(next)
  );
}



/**
 * The raw tail of a segment starting at its first top-level redirection
 * operator (`>`, `>>`, `2>&1`, `<<EOF`, `<(…)`, …). Quotes, escapes and
 * command substitutions are skipped, so an operator inside `"…"`, `'…'`,
 * `$(…)` or `` `…` `` does not count. A leading fd digit belongs to the
 * operator (`2>err`) only when it is its own word — `abc2>f` redirects
 * stdout and the `2` is text. Returns "" when the segment has no
 * redirection. Tokenizers drop redirections, so a caller that rebuilds a
 * segment from tokens uses this to put the redirect back.
 */
export function redirectTail(segment: string): string {
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '"' || ch === "'") {
      i = quotedSpan(segment, i, ch).end - 1;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      const end = substitutionEnd(segment, i);
      if (end > i) {
        i = end - 1;
        continue;
      }
    }
    if ((ch === "<" || ch === ">") && segment[i + 1] === "(") {
      // Process substitution `<(…)`/`>(…)` is a word, not a redirection:
      // its `<`/`>` must not open the tail.
      const cap = captureParen(segment, i + 2);
      if (cap !== null) {
        i = cap.end - 1;
        continue;
      }
    }
    if (ch === "$" && segment[i + 1] === "{") {
      // `${x:-a > b}` expands at run time; a `>` inside it is text, not a
      // redirection. Skip the balanced span (quotes and nested braces
      // inside it still count toward the depth).
      let depth = 1;
      let k = i + 2;
      let innerQuote: string | null = null;
      for (; k < segment.length && depth > 0; k++) {
        const c = segment[k];
        if (innerQuote !== null) {
          if (c === "\\" && innerQuote === '"') {
            k++;
            continue;
          }
          if (c === innerQuote) innerQuote = null;
          continue;
        }
        if (c === '"' || c === "'") {
          innerQuote = c;
          continue;
        }
        if (c === "\\") {
          k++;
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") depth--;
      }
      if (depth === 0) {
        i = k - 1;
        continue;
      }
    }
    if (ch === "`") {
      const end = backtickEnd(segment, i);
      if (end > i) {
        i = end - 1;
        continue;
      }
    }
    if (operatorAt(segment, i) === "") continue;
    let j = i;
    while (j > 0 && segment[j - 1] >= "0" && segment[j - 1] <= "9") j--;
    // The fd digit is its own word only after an UNESCAPED delimiter: an
    // escaped blank (`a\ 2>out`) leaves the `2` inside the word, so the `>`
    // is a plain redirect and the tail must not claim stderr.
    if (j < i && j > 0 && (!isTokenDelimiter(segment[j - 1]) || isEscaped(segment, j - 1))) j = i;
    return segment.slice(j);
  }
  return "";
}
