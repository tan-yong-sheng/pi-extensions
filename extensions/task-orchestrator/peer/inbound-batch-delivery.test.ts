import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createInboundPeerDelivery,
	peerMessageCustom,
	type InboundCustomMessage,
	type PeerMessageDetails,
} from "./inbound-peer.ts";

const dirs: string[] = [];
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "inbound-batch-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function details(messageId: string, over: Partial<PeerMessageDetails> = {}): PeerMessageDetails {
	return {
		from: { name: "peer-a", id: "id-a", ref: "ref-a" },
		text: `hello ${messageId}`,
		summary: "hi",
		messageId,
		sentAt: 1000,
		...over,
	};
}

function sentLog() {
	const sent: { message: InboundCustomMessage; options: unknown }[] = [];
	return {
		sent,
		send: async (message: InboundCustomMessage, options: { triggerTurn: boolean; deliverAs: "followUp" }) => {
			sent.push({ message, options });
		},
	};
}

function delivery(agentDirPath: string, sessionId: string | null, send: ReturnType<typeof sentLog>["send"], extra = {}) {
	return createInboundPeerDelivery({
		agentDir: agentDirPath,
		sessionId,
		authority: "AUTHORITY",
		send,
		...extra,
	});
}

describe("batching", () => {
	test("frames that arrive together are delivered as one message", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { batchWindowMs: 20 });
		await Promise.all([d.submit(details("m1")), d.submit(details("m2")), d.submit(details("m3"))]);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.message.content).toContain("<peer-message-batch count=\"3\">");
		expect(sent[0]!.message.content).toContain("hello m1");
		expect(sent[0]!.message.content).toContain("hello m2");
		expect(sent[0]!.message.content).toContain("hello m3");
		// The authority block appears once for the whole group.
		expect(sent[0]!.message.content.split("AUTHORITY")).toHaveLength(2);
	});

	test("one frame alone is delivered verbatim, byte-identical to the unbatched path", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { batchWindowMs: 20 });
		await d.submit(details("m1"));
		expect(sent).toHaveLength(1);
		expect(sent[0]!.message.content).toBe(peerMessageCustom(details("m1"), "AUTHORITY").content);
		expect(sent[0]!.message.details).not.toHaveProperty("batch");
	});

	test("frames that arrive apart are delivered separately", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { batchWindowMs: 5 });
		await d.submit(details("m1"));
		await new Promise((resolve) => setTimeout(resolve, 30));
		await d.submit(details("m2"));
		expect(sent).toHaveLength(2);
	});

	test("every frame of a batch keeps its own durable record", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { batchWindowMs: 20 });
		await Promise.all([d.submit(details("m1")), d.submit(details("m2"))]);
		expect(sent).toHaveLength(1);
		// A fresh process sees both records: the batch delivered two frames,
		// so two records must survive.
		const { sent: sent2, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent2.map((s) => s.message.details)).toMatchObject([
			{ messageId: "m1" },
			{ messageId: "m2" },
		]);
	});

	test("a batched transcript entry confirms every frame of the batch", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { batchWindowMs: 20 });
		await Promise.all([d.submit(details("m1")), d.submit(details("m2"))]);
		expect(sent).toHaveLength(1);
		// The transcript holds ONE entry for the batch, carrying both ids.
		const { sent: sent2, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => [
			{
				type: "custom_message",
				customType: "peer-message",
				details: { batch: true, messageIds: ["m1", "m2"] },
			},
		]);
		expect(sent2).toHaveLength(0);
	});

	test("a failed batch send fails every frame of the batch", async () => {
		const dir = agentDir();
		const failing = async () => {
			throw new Error("boom");
		};
		const d = delivery(dir, "s1", failing, { batchWindowMs: 20 });
		// The handlers attach before the flush fires, so neither rejection
		// is ever unhandled.
		const first = d.submit(details("m1")).then(
			() => "resolved",
			(error: unknown) => error,
		);
		const second = d.submit(details("m2")).then(
			() => "resolved",
			(error: unknown) => error,
		);
		expect(await first).toBeInstanceOf(Error);
		expect(await second).toBeInstanceOf(Error);
		// No record is left behind for a send that failed.
		const { sent, send } = sentLog();
		await delivery(dir, "s1", send).reconcile(() => []);
		expect(sent).toHaveLength(0);
	});
});
