import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONTROL_KINDS,
	MAX_CONTROL_MESSAGE_BYTES,
	MAX_PENDING_FOLLOW_UPS,
	closeControlInbox,
	closeControlInboxIfEmpty,
	consumeControlInbox,
	controlInboxClosed,
	createControlInbox,
	createControlInboxAt,
	listControlInbox,
	mintRunControlInbox,
	submitControlRequest,
	type ControlRequest,
} from "./control-inbox.ts";

function inbox(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "control-inbox-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function laneFiles(dir: string, kind: string): string[] {
	const lane = join(dir, kind);
	if (!existsSync(lane)) return [];
	return readdirSync(lane).filter((name) => name.endsWith(".json"));
}

function allTmpLeftovers(dir: string): string[] {
	const found: string[] = [];
	for (const kind of [...CONTROL_KINDS, "consumed", "rejected"]) {
		const base = join(dir, kind);
		if (!existsSync(base)) continue;
		for (const name of readdirSync(base)) {
			if (name.includes(".tmp-")) found.push(`${kind}/${name}`);
		}
	}
	return found;
}

describe("submitControlRequest validation", () => {
	test("rejects non-object payloads with a stated reason", () => {
		const { dir, cleanup } = inbox();
		try {
			for (const payload of [null, undefined, "steer this", 42, ["steer"], true]) {
				const result = submitControlRequest(dir, payload as never);
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.reason).toContain("not an object");
			}
		} finally {
			cleanup();
		}
	});

	test("rejects an unknown kind", () => {
		const { dir, cleanup } = inbox();
		try {
			const result = submitControlRequest(dir, { kind: "stop", message: "halt", id: "r1", timestamp: 1 });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("kind");
		} finally {
			cleanup();
		}
	});

	test("rejects empty and whitespace-only messages", () => {
		const { dir, cleanup } = inbox();
		try {
			for (const message of ["", "   ", "\n\t"]) {
				const result = submitControlRequest(dir, { kind: "steer", message, id: "r1", timestamp: 1 });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.reason).toContain("empty");
			}
		} finally {
			cleanup();
		}
	});

	test("rejects an oversized message and states the bound", () => {
		const { dir, cleanup } = inbox();
		try {
			const big = "x".repeat(MAX_CONTROL_MESSAGE_BYTES + 1);
			const result = submitControlRequest(dir, { kind: "steer", message: big, id: "r1", timestamp: 1 });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain(String(MAX_CONTROL_MESSAGE_BYTES));
		} finally {
			cleanup();
		}
	});

	test("accepts a message at exactly the bound", () => {
		const { dir, cleanup } = inbox();
		try {
			const exact = "x".repeat(MAX_CONTROL_MESSAGE_BYTES);
			const result = submitControlRequest(dir, { kind: "steer", message: exact, id: "r1", timestamp: 1 });
			expect(result.ok).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("rejects malformed ids", () => {
		const { dir, cleanup } = inbox();
		try {
			for (const id of ["", "has space", "slash/id", "dot.id", "unicode-é", "x".repeat(200), 42, null]) {
				const result = submitControlRequest(dir, { kind: "steer", message: "hi", id, timestamp: 1 });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.reason).toContain("id");
			}
		} finally {
			cleanup();
		}
	});

	test("rejects a non-finite timestamp", () => {
		const { dir, cleanup } = inbox();
		try {
			for (const timestamp of [Number.NaN, Number.POSITIVE_INFINITY, "123", null]) {
				const result = submitControlRequest(dir, { kind: "steer", message: "hi", id: "r1", timestamp });
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.reason).toContain("timestamp");
			}
		} finally {
			cleanup();
		}
	});

	test("mints an id and timestamp when absent", () => {
		const { dir, cleanup } = inbox();
		try {
			const before = Date.now();
			const result = submitControlRequest(dir, { kind: "steer", message: "hi" });
			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.request.id.length).toBeGreaterThan(0);
				expect(result.request.timestamp).toBeGreaterThanOrEqual(before);
			}
		} finally {
			cleanup();
		}
	});
});

describe("submitControlRequest storage", () => {
	test("writes the request into the lane directory as parseable JSON", () => {
		const { dir, cleanup } = inbox();
		try {
			const result = submitControlRequest(dir, { kind: "follow-up", message: "then also do Y", id: "req-1", timestamp: 42 });
			expect(result.ok).toBe(true);
			const files = laneFiles(dir, "follow-up");
			expect(files).toHaveLength(1);
			const stored = JSON.parse(readFileSync(join(dir, "follow-up", files[0]!), "utf8")) as ControlRequest;
			expect(stored).toEqual({ kind: "follow-up", id: "req-1", timestamp: 42, message: "then also do Y" });
		} finally {
			cleanup();
		}
	});

	test("leaves no temporary file behind", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "one", id: "a", timestamp: 1 });
			submitControlRequest(dir, { kind: "steer", message: "two", id: "b", timestamp: 2 });
			expect(allTmpLeftovers(dir)).toEqual([]);
			expect(laneFiles(dir, "steer")).toHaveLength(2);
		} finally {
			cleanup();
		}
	});

	test("strips terminal escape sequences before storing", () => {
		const { dir, cleanup } = inbox();
		try {
			const hostile = "do this\x1b[31mred\x1b[0m and \x1b]8;;http://evil.example\x07link\x1b]8;;\x07 now";
			const result = submitControlRequest(dir, { kind: "steer", message: hostile, id: "esc-1", timestamp: 1 });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.request.message).not.toContain("\x1b");
			expect(result.request.message).toContain("do this");
			expect(result.request.message).toContain("now");
			const files = laneFiles(dir, "steer");
			const raw = readFileSync(join(dir, "steer", files[0]!), "utf8");
			expect(raw).not.toContain("\x1b");
		} finally {
			cleanup();
		}
	});

	test("a message that is only escape bytes is rejected as empty", () => {
		const { dir, cleanup } = inbox();
		try {
			const result = submitControlRequest(dir, { kind: "steer", message: "\x1b[31m\x1b[0m", id: "esc-2", timestamp: 1 });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("empty");
		} finally {
			cleanup();
		}
	});

	test("a same id + timestamp retry is refused instead of overwriting", () => {
		const { dir, cleanup } = inbox();
		try {
			const first = submitControlRequest(dir, { kind: "steer", message: "original", id: "dup-ts", timestamp: 5 });
			expect(first.ok).toBe(true);
			const retry = submitControlRequest(dir, { kind: "steer", message: "different body", id: "dup-ts", timestamp: 5 });
			expect(retry.ok).toBe(false);
			if (!retry.ok) expect(retry.reason).toContain("duplicate");
			// The original request is untouched.
			const { requests } = consumeControlInbox(dir);
			expect(requests).toHaveLength(1);
			expect(requests[0]!.message).toBe("original");
		} finally {
			cleanup();
		}
	});

	test("bounds the number of pending follow-ups but not steer requests", () => {
		const { dir, cleanup } = inbox();
		try {
			for (let i = 0; i < MAX_PENDING_FOLLOW_UPS; i++) {
				const result = submitControlRequest(dir, { kind: "follow-up", message: `q${i}`, id: `q-${i}`, timestamp: i });
				expect(result.ok).toBe(true);
			}
			const overflow = submitControlRequest(dir, { kind: "follow-up", message: "one more", id: "q-over", timestamp: 99 });
			expect(overflow.ok).toBe(false);
			if (!overflow.ok) expect(overflow.reason).toContain("full");
			// Steer lane is a different bound story: corrections are not queued work.
			for (let i = 0; i < MAX_PENDING_FOLLOW_UPS + 2; i++) {
				const result = submitControlRequest(dir, { kind: "steer", message: `s${i}`, id: `s-${i}`, timestamp: i });
				expect(result.ok).toBe(true);
			}
		} finally {
			cleanup();
		}
	});

	test("a real concurrent submit of the same id+timestamp refuses the loser without altering the winner (#107 A2/A3)", async () => {
		// The bug class is INTERLEAVING: two writers publishing the same
		// file name must not both be told "accepted" while the second
		// payload silently replaces the first. Real concurrency (separate
		// worker threads racing on the same inbox), not a simulated one.
		const { dir, cleanup } = inbox();
		try {
			const modulePath = new URL("./control-inbox.ts", import.meta.url).href;
			const workers = Array.from({ length: 6 }, (_, index) => new Worker(
				`
				const { parentPort, workerData } = require("node:worker_threads");
				const { submitControlRequest } = require(workerData.modulePath);
				const r = submitControlRequest(workerData.dir, { kind: "steer", message: "body-" + workerData.index, id: "race-id", timestamp: 4242 });
				parentPort.postMessage(r.ok ? { ok: true, message: r.request.message } : { ok: false });
				`,
				{ eval: true, workerData: { dir, modulePath, index } },
			));
			type RaceResult = { ok: true; message: string } | { ok: false };
			const results = await Promise.all(workers.map((worker) => new Promise<RaceResult>((resolve) => {
				worker.on("message", (message) => resolve(message as RaceResult));
				worker.on("error", () => resolve({ ok: false }));
			})));
			for (const worker of workers) worker.terminate();
			// Exactly ONE writer may be told "accepted".
			expect(results.filter((r) => r.ok)).toHaveLength(1);
			// And the stored payload is that winner's, unaltered.
			const files = laneFiles(dir, "steer");
			expect(files).toHaveLength(1);
			const stored = JSON.parse(readFileSync(join(dir, "steer", files[0]!), "utf8")) as ControlRequest;
			const winner = results.find((r): r is { ok: true; message: string } => r.ok === true);
			expect(winner).toBeDefined();
			expect(stored.message).toBe(winner!.message);
			expect(stored.id).toBe("race-id");
			// No temp leftovers from the refused writers.
			expect(allTmpLeftovers(dir)).toEqual([]);
		} finally {
			cleanup();
		}
	});
});

describe("consumeControlInbox", () => {
	test("returns requests ordered by (timestamp, then id) across both lanes", () => {
		const { dir, cleanup } = inbox();
		try {
			// Submitted out of order on purpose.
			submitControlRequest(dir, { kind: "follow-up", message: "later", id: "z-9", timestamp: 30 });
			submitControlRequest(dir, { kind: "steer", message: "tie-b", id: "b-1", timestamp: 20 });
			submitControlRequest(dir, { kind: "steer", message: "tie-a", id: "a-1", timestamp: 20 });
			submitControlRequest(dir, { kind: "follow-up", message: "earliest", id: "a-0", timestamp: 10 });
			const { requests, rejected } = consumeControlInbox(dir);
			expect(rejected).toEqual([]);
			expect(requests.map((r) => r.id)).toEqual(["a-0", "a-1", "b-1", "z-9"]);
			expect(requests.map((r) => r.message)).toEqual(["earliest", "tie-a", "tie-b", "later"]);
		} finally {
			cleanup();
		}
	});

	test("consumes exactly once: a second read yields nothing", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "once", id: "once-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "twice", id: "once-2", timestamp: 2 });
			const first = consumeControlInbox(dir);
			expect(first.requests).toHaveLength(2);
			expect(laneFiles(dir, "steer")).toEqual([]);
			expect(laneFiles(dir, "follow-up")).toEqual([]);
			const second = consumeControlInbox(dir);
			expect(second.requests).toEqual([]);
			expect(second.rejected).toEqual([]);
			// Consumed files are retained under consumed/<kind>/ for diagnosis.
			expect(readdirSync(join(dir, "consumed", "steer"))).toHaveLength(1);
			expect(readdirSync(join(dir, "consumed", "follow-up"))).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("a request id is applied at most once across duplicate pending files", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "first", id: "dup-1", timestamp: 5 });
			submitControlRequest(dir, { kind: "steer", message: "second", id: "dup-1", timestamp: 9 });
			const { requests, rejected } = consumeControlInbox(dir);
			expect(requests).toHaveLength(1);
			expect(requests[0]!.message).toBe("first");
			expect(rejected).toHaveLength(1);
			expect(rejected[0]!.reason).toContain("duplicate");
		} finally {
			cleanup();
		}
	});

	test("an in-flight temp file is invisible to the reader", () => {
		const { dir, cleanup } = inbox();
		try {
			mkdirSync(join(dir, "steer"), { recursive: true });
			writeFileSync(join(dir, "steer", ".pending.tmp-abc123"), `{"kind":"steer","id":"half","timestamp":1,"message":"par`);
			const { requests } = consumeControlInbox(dir);
			expect(requests).toEqual([]);
			// The temp file is left alone, not consumed or rejected.
			expect(existsSync(join(dir, "steer", ".pending.tmp-abc123"))).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("corrupt and mismatched payloads are rejected with reasons, valid ones still delivered", () => {
		const { dir, cleanup } = inbox();
		try {
			mkdirSync(join(dir, "steer"), { recursive: true });
			writeFileSync(join(dir, "steer", "bad-json.json"), "{not json");
			writeFileSync(join(dir, "steer", "not-object.json"), JSON.stringify([1, 2, 3]));
			writeFileSync(join(dir, "steer", "wrong-lane.json"), JSON.stringify({ kind: "follow-up", id: "wl-1", timestamp: 1, message: "hi" }));
			submitControlRequest(dir, { kind: "steer", message: "good", id: "good-1", timestamp: 7 });
			const { requests, rejected } = consumeControlInbox(dir);
			expect(requests.map((r) => r.id)).toEqual(["good-1"]);
			expect(rejected).toHaveLength(3);
			const reasons = rejected.map((r) => r.reason).join(" | ");
			expect(reasons).toContain("JSON");
			expect(reasons).toContain("not an object");
			expect(reasons).toContain("lane");
			// Rejected files moved aside, lane dir clean for the next pass.
			expect(laneFiles(dir, "steer")).toEqual([]);
			expect(readdirSync(join(dir, "rejected", "steer"))).toHaveLength(3);
		} finally {
			cleanup();
		}
	});

	test("a missing inbox directory consumes as empty, not an error", () => {
		const dir = join(tmpdir(), "control-inbox-never-created-" + Date.now());
		const { requests, rejected } = consumeControlInbox(dir);
		expect(requests).toEqual([]);
		expect(rejected).toEqual([]);
	});

	test("a kinds filter consumes only the named lanes and leaves the rest pending", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "s", id: "flt-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "follow-up", message: "f", id: "flt-2", timestamp: 2 });
			// The steer watch (#99) drains only its own lane: a follow-up
			// claimed here would be stranded in consumed/ and never reach
			// the exit drain (#100).
			const { requests } = consumeControlInbox(dir, ["steer"]);
			expect(requests.map((r) => r.id)).toEqual(["flt-1"]);
			const listed = listControlInbox(dir);
			expect(listed.requests.map((r) => r.id)).toEqual(["flt-2"]);
			const rest = consumeControlInbox(dir);
			expect(rest.requests.map((r) => r.id)).toEqual(["flt-2"]);
		} finally {
			cleanup();
		}
	});

	test("a rejection whose move fails is not re-reported on every scan (#107 A5)", () => {
		const { dir, cleanup } = inbox();
		try {
			// A bad payload that cannot be moved into rejected/ stays in the
			// live lane. Before the fix it was reported as a fresh rejection
			// on EVERY scan — the runner's steer watch ticks every 250ms, so
			// that was an unbounded re-report loop that also starved the
			// rejected surface.
			mkdirSync(join(dir, "steer"), { recursive: true });
			writeFileSync(join(dir, "steer", "bad-json.json"), "{not json");
			// Make the destination unwritable so the claim fails.
			mkdirSync(join(dir, "rejected"), { recursive: true, mode: 0o700 });
			mkdirSync(join(dir, "rejected", "steer"), { mode: 0o500 });
			const first = consumeControlInbox(dir);
			// Not reported as a rejection: the move never happened.
			expect(first.rejected).toEqual([]);
			// The failed move is reported DISTINCTLY, so the stuck file is
			// visible without being re-reported as a fresh rejection.
			expect(first.moveFailed).toHaveLength(1);
			expect(first.moveFailed?.[0]?.name).toBe("bad-json.json");
			expect(first.moveFailed?.[0]?.reason).toContain("JSON");
			// A second scan must not turn it into a rejection either.
			const second = consumeControlInbox(dir);
			expect(second.rejected).toEqual([]);
			expect(second.moveFailed).toHaveLength(1);
			// The file is still in the live lane (it was never moved).
			expect(laneFiles(dir, "steer")).toEqual(["bad-json.json"]);
		} finally {
			// Restore write permission so the cleanup can remove the tree.
			try {
				chmodSync(join(dir, "rejected", "steer"), 0o700);
			} catch {
				// Best-effort: the cleanup removes the tree recursively anyway.
			}
			cleanup();
		}
	});

	test("a rejection is reported once, after its file moved into rejected/", () => {
		const { dir, cleanup } = inbox();
		try {
			mkdirSync(join(dir, "steer"), { recursive: true });
			writeFileSync(join(dir, "steer", "bad-json.json"), "{not json");
			const first = consumeControlInbox(dir);
			expect(first.rejected).toHaveLength(1);
			expect(first.rejected[0]?.reason).toContain("JSON");
			expect(first.moveFailed).toBeUndefined();
			// The payload moved aside: the lane is clean and a second scan
			// reports nothing at all.
			expect(laneFiles(dir, "steer")).toEqual([]);
			expect(readdirSync(join(dir, "rejected", "steer"))).toHaveLength(1);
			const second = consumeControlInbox(dir);
			expect(second.rejected).toEqual([]);
			expect(second.moveFailed).toBeUndefined();
		} finally {
			cleanup();
		}
	});
});

describe("closeControlInbox", () => {
	test("a close that cannot take the lock fails loudly instead of reporting a close that never happened", async () => {		const { dir, cleanup } = inbox();
		try {
			// Hold the lock with a directory that cannot be removed: the
			// stale-break does rmdir(2), which fails on a non-empty
			// directory, so the lock stays held past LOCK_TIMEOUT_MS and
			// withInboxLock gives up.
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "holder"), "held");
			// The lock is fresh, so the stale-break does not fire until
			// LOCK_STALE_MS; wait past it so the attempt is made and fails.
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			expect(() => closeControlInbox(dir)).toThrow(/could not be closed/);
			// The marker must NOT be published: a close that never happened
			// must not look like a close, or later submits would be refused
			// against a marker nobody wrote.
			expect(controlInboxClosed(dir)).toBe(false);
			// A submit that cannot take the lock is refused with a stated
			// reason, and nothing is left behind — the request is neither
			// accepted nor silently dropped.
			const refused = submitControlRequest(dir, { kind: "follow-up", message: "during held lock", id: "afc-1", timestamp: 1 });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reason).toContain("busy");
			expect(consumeControlInbox(dir).requests).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("a closed inbox refuses new requests with a stated reason but still drains pending ones", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "pending", id: "p-1", timestamp: 1 });
			closeControlInbox(dir);
			expect(controlInboxClosed(dir)).toBe(true);
			const refused = submitControlRequest(dir, { kind: "steer", message: "late", id: "p-2", timestamp: 2 });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reason).toContain("closed");
			// The runner drains what was already accepted at exit.
			const { requests } = consumeControlInbox(dir);
			expect(requests.map((r) => r.id)).toEqual(["p-1"]);
		} finally {
			cleanup();
		}
	});

	test("a submit concurrent with a close is never stranded", () => {
		const { dir, cleanup } = inbox();
		try {
			// The interleaving OCR flagged: a writer publishing while the
			// runner is closing. The invariant that matters is not the
			// timing but the outcome: the request is either committed and
			// drained by the final pass, or refused — never accepted into a
			// lane nobody will read.
			const accepted = submitControlRequest(dir, { kind: "follow-up", message: "raced", id: "race-1", timestamp: 1 });
			expect(accepted.ok).toBe(true);
			// The runner publishes the close marker BEFORE it drains, so this
			// request is already in the fixed set the drain will deliver.
			closeControlInbox(dir);
			expect(consumeControlInbox(dir).requests.map((r) => r.id)).toEqual(["race-1"]);
			// Anything arriving after the close is refused, with nothing left
			// behind in either lane or in a temp file.
			const refused = submitControlRequest(dir, { kind: "follow-up", message: "late", id: "race-2", timestamp: 2 });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reason).toContain("closed");
			expect(consumeControlInbox(dir).requests).toEqual([]);
			const lane = join(dir, "follow-up");
			expect(readdirSync(lane).filter((f) => f.includes("race-2"))).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("a submit that arrives after the close is refused, so the drained set is fixed", () => {
		const { dir, cleanup } = inbox();
		try {
			// The invariant the runner depends on: once the close marker is
			// published, NO new request can be accepted. That is what makes
			// "close first, then drain" safe — the set of requests to deliver
			// is known before the drain starts, so a request can never land
			// in a lane the drain has already passed.
			//
			// Regression: an earlier implementation closed the inbox AFTER
			// draining, so a submit in that window was accepted into a lane
			// nobody would ever read again. The user was told it was
			// accepted; the instruction was silently dropped.
			const accepted = submitControlRequest(dir, { kind: "steer", message: "before close", id: "pre-1", timestamp: 1 });
			expect(accepted.ok).toBe(true);
			closeControlInbox(dir);
			// After the close, a submit is refused — so the runner's drain
			// cannot miss it.
			const late = submitControlRequest(dir, { kind: "steer", message: "after close", id: "post-1", timestamp: 2 });
			expect(late.ok).toBe(false);
			if (!late.ok) expect(late.reason).toContain("closed");
			// The drain therefore sees exactly the pre-close request.
			expect(consumeControlInbox(dir).requests.map((r) => r.id)).toEqual(["pre-1"]);
		} finally {
			cleanup();
		}
	});

	test("a stale lock is broken, so a killed holder cannot wedge the inbox", async () => {
		const { dir, cleanup } = inbox();
		try {
			// The inbox lock breaks a holder that has held it for longer than
			// LOCK_STALE_MS, on the assumption that such a holder is dead.
			// That assumption is only safe because every critical section is
			// a handful of sub-millisecond writes — so the lock must never
			// be held across something slow. The runner's final drain
			// therefore runs OUTSIDE the lock (asserted in runner.test.ts);
			// this test pins the safety valve that keeps a killed holder
			// from wedging the inbox forever.
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			// Age the lock past the stale threshold.
			const stale = Date.now() / 1000 - 5;
			utimesSync(lock, stale, stale);
			let writerDone = false;
			let submitOk = false;
			const writer = new Worker(
				`
				const { parentPort, workerData } = require("node:worker_threads");
				const { submitControlRequest } = require(workerData.modulePath);
				const r = submitControlRequest(workerData.dir, { kind: "steer", message: "x", id: "w-1", timestamp: 1 });
				parentPort.postMessage(r.ok);
				`,
				{
					eval: true,
					workerData: { dir, modulePath: new URL("./control-inbox.ts", import.meta.url).href },
				},
			);
			const done = new Promise((resolve) => {
				writer.on("message", (m) => {
					writerDone = true;
					submitOk = m;
					resolve(m);
				});
				writer.on("error", () => resolve("error"));
			});
			// The stale lock is broken, so the writer proceeds without waiting
			// for the timeout.
			expect(await done).toBe(true);
			expect(submitOk).toBe(true);
			expect(writerDone).toBe(true);
			writer.terminate();
		} finally {
			cleanup();
		}
	});

	test("submit and close exclude each other — a close cannot interleave a submit", async () => {
		const { dir, cleanup } = inbox();
		try {
			// The mechanism that closes the race: submit and close contend for
			// the same lock, so they cannot interleave. Hold the lock the way a
			// slow submit would, run a close on another thread, and assert it
			// does NOT complete while the lock is held. Without the lock the
			// close returns immediately — the exact interleaving that stranded
			// a request in an already-drained lane.
			mkdirSync(join(dir, ".lock"), { mode: 0o700 });
			let closeDone = false;
			const closer = new Worker(
				`
				const { parentPort, workerData } = require("node:worker_threads");
				const { closeControlInbox } = require(workerData.modulePath);
				closeControlInbox(workerData.dir);
				parentPort.postMessage("closed");
				`,
				{
					eval: true,
					workerData: { dir, modulePath: new URL("./control-inbox.ts", import.meta.url).href },
				},
			);
			const closed = new Promise((resolve) => {
				closer.on("message", (m) => {
					closeDone = true;
					resolve(m);
				});
				closer.on("error", () => resolve("error"));
			});
			// Give the closer ample time to run if it were not excluded.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(closeDone).toBe(false);
			// Release the lock: the close now proceeds.
			rmdirSync(join(dir, ".lock"));
			expect(await closed).toBe("closed");
			expect(controlInboxClosed(dir)).toBe(true);
			closer.terminate();
		} finally {
			cleanup();
		}
	});

	test("a request committed before the close is drained, not stranded", () => {		const { dir, cleanup } = inbox();
		try {
			// The other side of the ordering: a submit that wins the lock first
			// is in the lane, so the runner's final pass still delivers it.
			const accepted = submitControlRequest(dir, { kind: "follow-up", message: "won the race", id: "won-1", timestamp: 1 });
			expect(accepted.ok).toBe(true);
			closeControlInbox(dir);
			expect(controlInboxClosed(dir)).toBe(true);
			expect(consumeControlInbox(dir).requests.map((r) => r.id)).toEqual(["won-1"]);
			// And once closed, further submits are refused with nothing left behind.
			const refused = submitControlRequest(dir, { kind: "follow-up", message: "too late", id: "late-1", timestamp: 2 });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reason).toContain("closed");
			expect(consumeControlInbox(dir).requests).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("closeControlInboxIfEmpty distinguishes a pending request from an unavailable lock", async () => {
		const { dir, cleanup } = inbox();
		try {
			// A pending request: the close is REFUSED, and the caller must
			// drain and retry. This is the ordinary case.
			submitControlRequest(dir, { kind: "follow-up", message: "pending", id: "tri-1", timestamp: 1 });
			expect(closeControlInboxIfEmpty(dir)).toBe(false);
			expect(controlInboxClosed(dir)).toBe(false);

			// An unavailable lock: neither closed nor "a request is pending".
			// The caller must not treat this as "retry forever" — the drain
			// would spin on a lock that never frees.
			const lock = join(dir, ".lock");
			mkdirSync(lock, { mode: 0o700 });
			writeFileSync(join(lock, "holder"), "held");
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			expect(closeControlInboxIfEmpty(dir)).toBeUndefined();

			// With the lock released, the close succeeds once the lane is empty.
			rmSync(lock, { recursive: true, force: true });
			consumeControlInbox(dir);
			expect(closeControlInboxIfEmpty(dir)).toBe(true);
			expect(controlInboxClosed(dir)).toBe(true);
		} finally {
			cleanup();
		}
	});
});

describe("listControlInbox", () => {
	test("reports pending requests without consuming them", () => {
		const { dir, cleanup } = inbox();
		try {
			submitControlRequest(dir, { kind: "steer", message: "s", id: "l-1", timestamp: 2 });
			submitControlRequest(dir, { kind: "follow-up", message: "f", id: "l-2", timestamp: 1 });
			const listed = listControlInbox(dir);
			expect(listed.requests.map((r) => r.id)).toEqual(["l-2", "l-1"]);
			// Nothing moved: a later consume still yields both.
			const consumed = consumeControlInbox(dir);
			expect(consumed.requests).toHaveLength(2);
		} finally {
			cleanup();
		}
	});
});

describe("mintRunControlInbox", () => {
	test("mints a usable inbox under bgTasksTmpDir and returns its path", () => {
		const previous = process.env.TMPDIR;
		const root = mkdtempSync(join(tmpdir(), "control-inbox-mint-"));
		process.env.TMPDIR = root;
		try {
			const dir = mintRunControlInbox("agent-deadbeef-42");
			expect(dir.startsWith(join(root, "pi-bg-tasks"))).toBe(true);
			expect(dir.endsWith("agent-deadbeef-42.inbox")).toBe(true);
			const stat = lstatSync(dir);
			expect(stat.isDirectory()).toBe(true);
			expect(stat.isSymbolicLink()).toBe(false);
			// Immediately usable: a request submitted through the minted path lands.
			const result = submitControlRequest(dir, { kind: "steer", message: "hi", id: "mint-1", timestamp: 1 });
			expect(result.ok).toBe(true);
			expect(laneFiles(dir, "steer")).toHaveLength(1);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("two mints of the same label produce distinct directories", () => {
		const previous = process.env.TMPDIR;
		const root = mkdtempSync(join(tmpdir(), "control-inbox-mint-"));
		process.env.TMPDIR = root;
		try {
			const first = mintRunControlInbox("agent-cafe-7");
			const second = mintRunControlInbox("agent-cafe-7");
			expect(second).not.toBe(first);
			expect(existsSync(first)).toBe(true);
			expect(existsSync(second)).toBe(true);
			// Both remain independent inboxes.
			submitControlRequest(first, { kind: "steer", message: "a", id: "m-1", timestamp: 1 });
			submitControlRequest(second, { kind: "steer", message: "b", id: "m-2", timestamp: 1 });
			expect(laneFiles(first, "steer")).toHaveLength(1);
			expect(laneFiles(second, "steer")).toHaveLength(1);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("sanitizes the label to a single path segment and rejects empty ones", () => {
		const previous = process.env.TMPDIR;
		const root = mkdtempSync(join(tmpdir(), "control-inbox-mint-"));
		process.env.TMPDIR = root;
		try {
			const dir = mintRunControlInbox("agent hash/with bad chars:99");
			expect(dir.startsWith(join(root, "pi-bg-tasks"))).toBe(true);
			const base = dir.slice(dir.lastIndexOf("/") + 1);
			expect(base).not.toContain("..");
			for (const bad of ["", ".", ".."]) {
				expect(() => mintRunControlInbox(bad)).toThrow();
			}
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("createControlInbox", () => {
	test("creates the inbox under bgTasksTmpDir with owner-only permissions", () => {
		const previous = process.env.TMPDIR;
		const root = mkdtempSync(join(tmpdir(), "control-inbox-root-"));
		process.env.TMPDIR = root;
		try {
			const dir = createControlInbox("agent-testhash-7");
			expect(dir.startsWith(join(root, "pi-bg-tasks"))).toBe(true);
			expect(dir.endsWith("agent-testhash-7.inbox")).toBe(true);
			const stat = lstatSync(dir);
			expect(stat.isDirectory()).toBe(true);
			expect(stat.isSymbolicLink()).toBe(false);
			expect(stat.mode & 0o777).toBe(0o700);
			for (const kind of CONTROL_KINDS) {
				expect(lstatSync(join(dir, kind)).isDirectory()).toBe(true);
			}
			// Round-trip: a request submitted through the created path lands in its lane.
			const result = submitControlRequest(dir, { kind: "steer", message: "hi", id: "rt-1", timestamp: 1 });
			expect(result.ok).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects a symlinked inbox directory instead of writing through it", () => {
		const { dir, cleanup } = inbox();
		const outside = mkdtempSync(join(tmpdir(), "control-inbox-outside-"));
		try {
			const link = join(dir, "agent-x-1.inbox");
			symlinkSync(outside, link, "dir");
			expect(() => createControlInboxAt(link)).toThrow();
			expect(readdirSync(outside)).toEqual([]);
		} finally {
			cleanup();
			rmSync(outside, { recursive: true, force: true });
		}
	});
});
