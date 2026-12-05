// refusal-text.ts — the one wording every target refusal uses (#223).
//
// Seam: pure text. Both messaging surfaces (`peer send` and the `subagent`
// control channel) refuse with these strings, so a mistyped target
// teaches the accepted grammar instead of only the failure.

/** The accepted target forms, named once so every refusal teaches the
 * same grammar. */
export const TARGET_FORMS =
	"Valid targets: a session name, a full session uuid, name [ref], an instance id, " +
	"an instance-id prefix, or one of this session's running subagents by pueue:<id> or agent-name stem.";

/** The peer protocol caps an error string at 4096 characters. A refusal
 * that lists every live peer can exceed that on a busy machine, and the
 * frame then fails validation instead of carrying the miss. */
const MAX_REFUSAL_LENGTH = 4096;

/** How many peer names the refusal may show before it truncates. */
const MAX_LISTED_PEERS = 20;

/** How many characters of a single peer name are shown. */
const MAX_PEER_NAME_LENGTH = 64;
/** A hex string that is not a live peer is very often a git object id.
 *
 * Session names and instance refs are both hex, so a target like
 * "d08bff32" is indistinguishable from a git SHA by shape alone. A refusal
 * that only says "no live peer matches" invites the reader to go looking
 * for a commit — which is how a peer message turned into a `git rev-parse`
 * hunt. Saying plainly that the target was NOT interpreted as a git
 * object, and what peer targets look like, closes that hole.
 *
 * The check is case-insensitive: a pasted git id is as likely to be
 * uppercase as lowercase. */
function looksLikeGitObject(target: string): boolean {
	return /^[0-9a-f]{7,40}$/i.test(target) && !/^01[0-9a-f]{6}$/i.test(target);
}

/** Render the live-peer list for a refusal.
 *
 * Peer names come from other sessions, so they are untrusted text: a name
 * containing a newline or an ANSI escape must not be able to forge extra
 * lines in the refusal, and the list must not grow without bound. Names
 * are therefore stripped to printable characters, capped in length, and
 * the whole list is capped in count and in total size. */
function livePeerSuffix(livePeers: readonly string[] | undefined): string {
	if (!livePeers || livePeers.length === 0) return "";
	const shown = livePeers.slice(0, MAX_LISTED_PEERS).map((name) => {
		const printable = name.replace(/[^\x20-\x7e]/g, "?").slice(0, MAX_PEER_NAME_LENGTH);
		return printable.length === name.length ? printable : `${printable}...`;
	});
	const rest = livePeers.length - shown.length;
	const tail = rest > 0 ? `, +${rest} more` : "";
	return ` Live peers: ${shown.join(", ")}${tail}.`;
}

/** A not-found refusal: names the refused target, the live peers when the
 * caller knows them, and the accepted forms.
 *
 * `livePeers` is the list of session names currently registered. It turns a
 * dead end into a next step: the reader sees who they could have meant.
 *
 * The result is capped so it always fits the protocol's error limit. */
export function notFoundRefusal(target: string, livePeers?: readonly string[]): string {
	const wanted = target.trim();
	const live = livePeerSuffix(livePeers);
	const head = `No live peer matches "${target}".`;
	const text = looksLikeGitObject(wanted)
		? `${head} This target was NOT interpreted as a git object — ` +
			`no commit, branch or ref was looked up. Peer targets are session ids (like "01a2324f") or ` +
			`instance refs (like "a1b2c3d4").${live} ${TARGET_FORMS}`
		: // A plainly mistyped name keeps the SHORT refusal: it does not get
		// the git-object lecture. It still lists the live peers, because
		// naming who the reader could have meant is the point of the list.
		`${head}${live} ${TARGET_FORMS}`;
	return text.length <= MAX_REFUSAL_LENGTH
		? text
		: `${text.slice(0, MAX_REFUSAL_LENGTH - 3)}...`;}
