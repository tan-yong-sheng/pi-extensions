// refusal-text.ts — the one wording every target refusal uses (#223).
//
// Seam: pure text. Both messaging surfaces (`peer send` and the `subagent`
// control channel) refuse with these strings, so a mistyped target
// teaches the accepted grammar instead of only the failure.

import { cutByGrapheme } from "../../lib/output-limits.ts";
import { formatPeerIdentityBounded, type DisplayPeer } from "./display-identity.ts";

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

/** How many characters of the refused target are echoed back. A target is
 * caller-supplied text of unbounded length, and the refusal has a hard
 * protocol cap: an unbounded echo would push the accepted-forms sentence
 * (the part that teaches the grammar) off the end. */
const MAX_TARGET_LENGTH = 120;

/** Characters that must never be echoed into a refusal: control, format, and
 * the Unicode line and paragraph separators. Any of them can forge an extra
 * line in output that other tooling renders. */
const UNSAFE_ECHO_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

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
 * lines in the refusal, and the list must not grow without bound. Control
 * and format characters are replaced, printable Unicode is kept (a session
 * name is allowed to contain it), each name is capped in length, and the
 * whole list is capped in count and trimmed to `budget`. */
function livePeerSuffix(
	livePeers: readonly DisplayPeer[] | undefined,
	participants: readonly DisplayPeer[] | undefined,
	budget = MAX_REFUSAL_LENGTH,
): string {
	if (!livePeers || livePeers.length === 0) return "";
	const set = participants ?? livePeers;
	const shown = livePeers.slice(0, MAX_LISTED_PEERS).map((peer) => {
		// Only control and format characters are removed. Printable Unicode
		// is kept as-is: a session named "equipe" is a valid peer name
		// (`cleanName` preserves it), and replacing it with "?" would list
		// a name the reader cannot actually target.
		//
		// The bound applies to the NAME, never to the whole identity: a
		// qualified name carries a ref, and cutting the string can drop the
		// ref that makes the entry a usable target.
		const cleaned = { ...peer, name: peer.name.replace(UNSAFE_ECHO_CHARS, "?") };
		return formatPeerIdentityBounded(cleaned, set, MAX_PEER_NAME_LENGTH);
	});
	const rest = livePeers.length - shown.length;
	const tail = rest > 0 ? `, +${rest} more` : "";
	// The list is a convenience; the accepted forms are the part that
	// teaches the grammar. When the budget is tight the list gives way.
	let list = `${shown.join(", ")}${tail}`;
	const room = Math.max(0, budget - " Live peers: .".length);
	if (list.length > room) list = `${list.slice(0, Math.max(0, room - 3))}...`;
	return ` Live peers: ${list}.`;
}

/** A not-found refusal: names the refused target, the live peers when the
 * caller knows them, and the accepted forms.
 *
 * `livePeers` is the list of sessions currently registered. It turns a
 * dead end into a next step: the reader sees who they could have meant.
 * Each entry is printed as the identity a `peer` call accepts.
 *
 * The result is capped so it always fits the protocol's error limit. */
export function notFoundRefusal(
	target: string,
	livePeers?: readonly DisplayPeer[],
	participants?: readonly DisplayPeer[],
): string {
	const wanted = target.trim();
	// The target is untrusted, caller-supplied text echoed into a refusal
	// that other tooling renders, so control and format characters are
	// replaced before it is shown: a newline in a target must not forge a
	// second line of output. The echo is cut on a grapheme boundary, so a
	// long target cannot end on half an astral character.
	const clean = wanted.replace(UNSAFE_ECHO_CHARS, "?");
	const cut = cutByGrapheme(clean, MAX_TARGET_LENGTH);
	const echoed = cut === clean ? clean : `${cut}...`;
	const head = `No live peer matches "${echoed}".`;
	const gitShaped = looksLikeGitObject(wanted);
	const note = gitShaped
		? " This target was NOT interpreted as a git object — " +
			"no commit, branch or ref was looked up. Peer targets are session ids (like \"01a2324f\") or " +
			"instance refs (like \"a1b2c3d4\")."
		: // A plainly mistyped name keeps the SHORT refusal it has always had:
			// no git-object lecture, and no live-peer list either. Extending the
			// list to every miss would change established user-facing wording,
			// which is not what this fix is for.
			"";
	// The accepted forms always fit; the live-peer list is trimmed to the
	// remaining budget so a long list never costs the grammar.
	const budget = MAX_REFUSAL_LENGTH - head.length - note.length - TARGET_FORMS.length - 1;
	const live = gitShaped ? livePeerSuffix(livePeers, participants, budget) : "";
	return `${head}${note}${live} ${TARGET_FORMS}`;
}
