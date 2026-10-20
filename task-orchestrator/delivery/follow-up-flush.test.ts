import { describe, expect, test } from "bun:test";
import { flushFollowUpBatch, type FollowUpSendOptions } from "./follow-up-flush.ts";

type Entry = { id: number };

function piLikeHost(initiallyBusy: boolean) {
	let busy = initiallyBusy;
	const started: number[] = [];
	const queued: number[] = [];
	const deferredContextOnly: number[] = [];
	const confirmed: number[] = [];
	const optionsSeen: FollowUpSendOptions[] = [];

	const sent = flushFollowUpBatch(
		[{ id: 1 }, { id: 2 }],
		(entry, options) => {
			optionsSeen.push(options);
			if (busy && options.triggerTurn) queued.push(entry.id);
			else if (busy) deferredContextOnly.push(entry.id);
			else if (options.triggerTurn) {
				started.push(entry.id);
				busy = true;
			}
		},
		(entry) => confirmed.push(entry.id),
		() => {},
	);

	return { sent, started, queued, deferredContextOnly, confirmed, optionsSeen };
}

describe("settled follow-up flush", () => {
	test("starts one turn while idle and queues every concurrent completion behind it", () => {
		const result = piLikeHost(false);

		expect(result.sent).toBe(2);
		expect(result.started).toEqual([1]);
		expect(result.queued).toEqual([2]);
		expect(result.deferredContextOnly).toEqual([]);
		expect(result.confirmed).toEqual([1, 2]);
		expect(result.optionsSeen).toEqual([
			{ deliverAs: "followUp", triggerTurn: true },
			{ deliverAs: "followUp", triggerTurn: true },
		]);
	});

	test("queues all completions when the parent agent is already busy", () => {
		const result = piLikeHost(true);

		expect(result.sent).toBe(2);
		expect(result.started).toEqual([]);
		expect(result.queued).toEqual([1, 2]);
		expect(result.deferredContextOnly).toEqual([]);
		expect(result.confirmed).toEqual([1, 2]);
	});

	test("leaves a failed notification and all later entries pending", () => {
		const attempts: number[] = [];
		const confirmed: number[] = [];
		const failures: number[] = [];
		const sent = flushFollowUpBatch(
			[{ id: 1 }, { id: 2 }, { id: 3 }],
			(entry) => {
				attempts.push(entry.id);
				if (entry.id === 2) throw new Error("send failed");
			},
			(entry) => confirmed.push(entry.id),
			(entry) => failures.push(entry.id),
		);

		expect(sent).toBe(1);
		expect(attempts).toEqual([1, 2]);
		expect(confirmed).toEqual([1]);
		expect(failures).toEqual([2]);
	});
});
