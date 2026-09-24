export type FollowUpSendOptions = {
	deliverAs: "followUp";
	triggerTurn: true;
};

/**
 * Send a settled batch as actual follow-up prompts. The first send may start
 * an idle Pi session immediately; later sends in the same batch then queue
 * behind that turn. Every entry must therefore retain triggerTurn=true.
 */
export function flushFollowUpBatch<T>(
	entries: readonly T[],
	send: (entry: T, options: FollowUpSendOptions) => void,
	confirm: (entry: T) => void,
	onError: (entry: T, error: unknown) => void,
): number {
	let sent = 0;
	for (const entry of entries) {
		try {
			send(entry, { deliverAs: "followUp", triggerTurn: true });
			confirm(entry);
			sent++;
		} catch (error) {
			onError(entry, error);
			break;
		}
	}
	return sent;
}
