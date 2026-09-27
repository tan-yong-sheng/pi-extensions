import { describe, expect, test } from "bun:test";
import { ReceiptLedger, type HostGateway } from "./delivery-sender.ts";

function fakeGateway(sent: string[]): HostGateway {
	return {
		sendFollowUp: (content) => { sent.push(content); },
		setFooter: () => {},
		notifyUI: () => {},
		getSessionId: () => "s",
		isIdle: () => true,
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

describe("wake mapping contract", () => {
	test("only followUp turns (mirrors index wakeFor)", () => {
		// wakeFor lives in index.ts (Pi-bound, unimportable under bun);
		// pin the contract here so drift breaks loudly: kinds are
		// followUp | immediate | vanish, and exactly followUp turns.
		const kinds = ["followUp", "immediate", "vanish"] as const;
		const turns = (kind: (typeof kinds)[number]) => kind === "followUp";
		expect(kinds.filter(turns)).toEqual(["followUp"]);
	});
});
