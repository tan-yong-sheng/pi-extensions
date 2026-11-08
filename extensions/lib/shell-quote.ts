/**
 * POSIX shell quoting.
 *
 * One definition of "safe to leave unquoted" for the whole repo: a word
 * made only of these characters is passed through verbatim by every POSIX
 * shell, so it needs no quotes. Anything else is single-quoted, which
 * suppresses every form of expansion — the `$(...)`, backtick and `$VAR`
 * forms a branch name or a path could otherwise trigger.
 *
 * Git refnames admit `;`, `$`, `&`, backticks and quotes (`check-ref-format`
 * forbids spaces, `~`, `^`, `:`, `?`, `*`, `[` and control bytes, but none
 * of those), so a name that reaches a shell command has to be quoted.
 *
 * The check looks for a character outside the safe set rather than for one
 * inside it: in JavaScript `$` also matches just before a final line
 * terminator, so `^...$` would accept "feat\n" and leave it unquoted, and
 * a newline in the word would change how the shell reads the command. An
 * empty word is quoted too: unquoted, it would vanish from the command.
 */
const UNSAFE_WORD = /[^A-Za-z0-9_\/\-.=:]/;

/** Quote a word for POSIX sh, leaving ordinary words untouched. */
export function shellQuote(arg: string): string {
	if (arg.length > 0 && !UNSAFE_WORD.test(arg)) return arg;
	return `'${arg.replace(/'/g, "'\\''")}'`;
}
