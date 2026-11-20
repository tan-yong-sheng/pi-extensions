import { describe, expect, test } from "bun:test";
import { ReceiptLedger, Sender, wakeFor, type HostGateway } from "./delivery-sender.ts";

function fakeGateway(sent: string[]): HostGateway {
	return {
		sendFollowUp: (content) => { sent.push(content); },
		sendNotify: (content) => { sent.push(content); },
	};
}

describe("delivery-sender ledger", () => {
	test("enqueue → sent → confirmed lifecycle", () => {
		const ledger = new ReceiptLedger();
		const r = ledger.enqueue("followUp", "s", 1);
		expect(r.state).toBe("queued");
		ledger.mark(r.id, "sent");
		expect(ledger.list("s")[0]?.state).toBe("sent");
		ledger.mark(r.id, "confirmed");
		expect(ledger.list("s")[0]?.state).toBe("confirmed");
	});

	test("supersede marks queued/sent for one id only", () => {
		const ledger = new ReceiptLedger();
		const a = ledger.enqueue("followUp", "s", 26);
		const b = ledger.enqueue("followUp", "s", 27);
		ledger.mark(a.id, "sent");
		// kill note for 26 still queued/unflushed when restart lands.
		const n = ledger.supersede("s", 26, "restarted");
		expect(n).toBe(1);
		expect(ledger.list("s").find((r) => r.id === a.id)?.state).toBe("superseded");
		expect(ledger.list("s").find((r) => r.id === b.id)?.state).toBe("queued");
	});

	test("kill→restart-before-flush leaves one coalesced trace", () => {
		const sent: string[] = [];
		const gateway = fakeGateway(sent);
		const ledger = new ReceiptLedger();
		// kill enqueues a follow-up note.
		const kill = ledger.enqueue("followUp", "s", 26);
		// restart lands before the flush: supersede, then the new run
		// enqueues its own note. Trace shows both, no silent loss.
		ledger.supersede("s", 26, "restarted");
		const rerun = ledger.enqueue("followUp", "s", 26);
		gateway.sendFollowUp("rerun done", {});
		ledger.mark(rerun.id, "sent");
		ledger.mark(rerun.id, "confirmed");
		const states = ledger.list("s").map((r) => `${r.numericId}:${r.state}`);
		expect(states).toEqual(["26:superseded", "26:confirmed"]);
		expect(kill.state).toBe("superseded");
		expect(sent).toEqual(["rerun done"]);
	});

	test("ring trims to max, trace-only across sessions", () => {
		const ledger = new ReceiptLedger(3);
		ledger.enqueue("followUp", "s", 1);
		ledger.enqueue("followUp", "s", 2);
		ledger.enqueue("immediate", "s", 3);
		ledger.enqueue("vanish", "s", 4);
		expect(ledger.list().map((r) => r.numericId)).toEqual([2, 3, 4]);
		expect(ledger.list("other")).toEqual([]);
	});
});

describe("through-path receipts", () => {
	test("immediate + vanish share the queued→sent→confirmed trace", () => {
		const ledger = new ReceiptLedger();
		const imm = ledger.enqueue("immediate", "s", 7);
		ledger.mark(imm.id, "sent");
		ledger.mark(imm.id, "confirmed");
		const van = ledger.enqueue("vanish", "s", 8);
		ledger.mark(van.id, "sent");
		ledger.mark(van.id, "confirmed");
		expect(ledger.list("s").map((r) => `${r.kind}:${r.state}`)).toEqual([
			"immediate:confirmed",
			"vanish:confirmed",
		]);
	});

	test("superseded coalesced note is trace-only (no delivery truth)", () => {
		const ledger = new ReceiptLedger();
		const kill = ledger.enqueue("followUp", "s", 26);
		expect(ledger.supersede("s", 26, "restarted")).toBe(1);
		// The coalesced note itself is a fresh immediate receipt.
		const note = ledger.enqueue("immediate", "s", 26);
		ledger.mark(note.id, "sent");
		ledger.mark(note.id, "confirmed");
		const states = ledger.list("s").map((r) => `${r.kind}:${r.state}`);
		expect(states).toEqual(["followUp:superseded", "immediate:confirmed"]);
		expect(kill.state).toBe("superseded");
	});
});

describe("dupe instrumentation", () => {
	test("same body twice for one id flags resend-suspect", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway: fakeGateway([]) });
		const a = sender.send("followUp", "s", 9, "SAME-BODY", {});
		sender.confirm(a);
		const b = sender.send("followUp", "s", 9, "SAME-BODY", {});
		sender.confirm(b);
		expect(sender.dupeSummary("s")).toContain("resend-suspect: pueue:9");
	});

	test("different bodies for one id classify multi-run (restart / vanish→Success)", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway: fakeGateway([]) });
		const a = sender.send("vanish", "s", 10, "VANISHED-BODY", {});
		sender.confirm(a);
		const b = sender.send("followUp", "s", 10, "SUCCESS-BODY", {});
		sender.confirm(b);
		expect(sender.dupeSummary("s")).toContain("multi-run: pueue:10");
		expect(sender.dupeSummary("s")).not.toContain("resend-suspect");
	});

	test("unconfirmed sends never flag", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway: fakeGateway([]) });
		sender.send("followUp", "s", 11, "BODY", {});
		sender.send("followUp", "s", 11, "BODY", {});
		expect(sender.dupeSummary("s")).toBe("");
	});

	test("A,A,B history flags both resend-suspect and multi-run", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway: fakeGateway([]) });
		for (const body of ["A", "A", "B"]) sender.confirm(sender.send("followUp", "s", 12, body, {}));
		const summary = sender.dupeSummary("s");
		expect(summary).toContain("resend-suspect: pueue:12");
		expect(summary).toContain("multi-run: pueue:12");
	});

	test("unhashed receipts never flag; unscoped summary stays session-keyed", () => {
		const ledger = new ReceiptLedger();
		ledger.enqueue("followUp", "s-a", 13);
		ledger.enqueue("followUp", "s-b", 13);
		for (const r of ledger.list()) ledger.mark(r.id, "confirmed");
		// Two unhashed confirms, even colliding on numeric id across
		// sessions, carry no body evidence — no suspect.
		expect(sender_unscoped(ledger)).toBe("");
	});
});

function sender_unscoped(ledger: ReceiptLedger): string {
	return new Sender(ledger).dupeSummary(undefined);
}

describe("wake mapping contract", () => {
	test("only followUp turns", () => {
		// wakeFor lives here now (moved from index.ts in C1); pin the
		// contract so drift breaks loudly: exactly followUp turns.
		expect(wakeFor("followUp")).toEqual({ triggerTurn: true });
		expect(wakeFor("immediate")).toEqual({ triggerTurn: false });
		expect(wakeFor("vanish")).toEqual({ triggerTurn: false });
	});
});

describe("Sender", () => {
	test("gateway send enqueues → sent; confirm marks confirmed", () => {
		const sent: string[] = [];
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway: fakeGateway(sent) });
		const rid = sender.send("followUp", "s", 1, "body", {});
		expect(sent).toEqual(["body"]);
		expect(rid).toBeDefined();
		expect(ledger.list("s")[0]?.state).toBe("sent");
		sender.confirm(rid);
		expect(ledger.list("s")[0]?.state).toBe("confirmed");
	});

	test("immediate kind routes to sendNotify", () => {
		const calls: Array<{ content: string }> = [];
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({
			gateway: {
				sendFollowUp: () => { throw new Error("must not use followUp path"); },
				sendNotify: (content) => { calls.push({ content }); },
			},
		});
		const rid = sender.send("immediate", "s", 2, "note", {});
		expect(calls.map((c) => c.content)).toEqual(["note"]);
		sender.confirm(rid);
		expect(ledger.list("s")[0]?.state).toBe("confirmed");
	});

	test("direct fallback carries kind when gateway unbound", () => {
		const seen: Array<{ kind: string }> = [];
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ direct: (_content, _details, kind) => { seen.push({ kind }); } });
		const rid = sender.send("vanish", "s", 3, "gone", {});
		expect(seen).toEqual([{ kind: "vanish" }]);
		sender.confirm(rid);
		expect(ledger.list("s")[0]?.state).toBe("confirmed");
	});

	test("unbound send drops trace-only and returns undefined", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		expect(sender.isBound).toBe(false);
		const rid = sender.send("immediate", "s", 4, "lost", {});
		expect(rid).toBeUndefined();
		expect(ledger.list("s")[0]?.state).toBe("dropped");
	});

	test("throwing gateway drops with reason and rethrows", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({
			gateway: {
				sendFollowUp: () => { throw new Error("boom"); },
				sendNotify: () => {},
			},
		});
		expect(() => sender.send("followUp", "s", 5, "x", {})).toThrow("boom");
		const found = ledger.list("s")[0];
		expect(found?.state).toBe("dropped");
		expect(found?.reason).toBe("boom");
	});
});

describe("delivery-sender sendBatch", () => {
	test("one batch sends a single message with one receipt per item", () => {
		const sent: string[] = [];
		const gateway = fakeGateway(sent);
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({ gateway });
		const ids = sender.sendBatch(
			"followUp",
			[
				{ sessionId: "s", numericId: 1, content: "one" },
				{ sessionId: "s", numericId: 2, content: "two" },
				{ sessionId: "s", numericId: 3, content: "three" },
			],
			"<background-task-batch count=\"3\">",
			{ id: "x" },
		);
		expect(sent).toEqual(["<background-task-batch count=\"3\">"]);
		expect(ids).toHaveLength(3);
		expect(ledger.list("s").map((r) => r.state)).toEqual(["sent", "sent", "sent"]);
		for (const id of ids ?? []) sender.confirm(id);
		expect(ledger.list("s").map((r) => r.state)).toEqual(["confirmed", "confirmed", "confirmed"]);
	});

	test("unbound batch drops every receipt and returns undefined", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		const ids = sender.sendBatch(
			"followUp",
			[
				{ sessionId: "s", numericId: 1, content: "one" },
				{ sessionId: "s", numericId: 2, content: "two" },
			],
			"batch",
			{},
		);
		expect(ids).toBeUndefined();
		expect(ledger.list("s").map((r) => r.state)).toEqual(["dropped", "dropped"]);
	});

	test("throwing gateway drops every receipt and rethrows", () => {
		const ledger = new ReceiptLedger();
		const sender = new Sender(ledger);
		sender.bind({
			gateway: {
				sendFollowUp: () => {
					throw new Error("boom");
				},
				sendNotify: () => {},
			},
		});
		expect(() =>
			sender.sendBatch(
				"followUp",
				[
					{ sessionId: "s", numericId: 1, content: "one" },
					{ sessionId: "s", numericId: 2, content: "two" },
				],
				"batch",
				{},
			),
		).toThrow("boom");
		expect(ledger.list("s").map((r) => r.state)).toEqual(["dropped", "dropped"]);
	});
});
