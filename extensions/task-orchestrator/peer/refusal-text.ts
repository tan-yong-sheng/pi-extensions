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

/** A not-found refusal: names the refused target and the accepted forms. */
export function notFoundRefusal(target: string): string {
	return `No live peer matches "${target}". ${TARGET_FORMS}`;
}
