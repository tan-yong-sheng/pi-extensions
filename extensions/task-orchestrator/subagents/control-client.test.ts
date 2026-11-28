import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeControlInbox } from "./control-inbox.ts";
import {
	cancelControlInbox,
	controlInboxStatus,
	FOLLOW_UP_LOG_MARKER,
	followUpTask,
	parseFollowUpLogLine,
	parseSteerLogLine,
	runPeerIdentity,
	steerTask,
	STEER_LOG_MARKER,
	type ControlClientDeps,
	type SteerTarget,
} from "./control-client.ts";

function tmpDir(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "control-client-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function target(over: Partial<SteerTarget> = {}): SteerTarget {
	return {
		numericId: 42,
		state: "running",
		subagentAgent: "scout",
		message: "focus on the parser",
		...over,
	};
}

function deps(over: Partial<ControlClientDeps> = {}): ControlClientDeps {
	return {
		// Default: the child never reports — exercises the pending path
		// without daemon timing.
		readLog: async () => "",
		sleep: async () => {},
		deadlineMs: 30,
		pollMs: 5,
		...over,
	};
}

function logWithDisposition(requestId: string, disposition: string): string {
	return `noise\n${STEER_LOG_MARKER} steer ${requestId} disposition=${disposition} :: hello\nmore noise`;
}

async function laneRequestId(dir: string): Promise<string> {
	const { readdirSync, readFileSync } = await import("node:fs");
	const files = readdirSync(join(dir, "steer")).filter((n) => n.endsWith(".json"));
	if (files.length === 0) return "";
	const req = JSON.parse(readFileSync(join(dir, "steer", files[0]!), "utf8")) as { id: string };
	return req.id;
}

describe("steerTask refusals", () => {
	test("an empty message is refused before any inbox work", async () => {
		const report = await steerTask(deps(), target({ message: "   " }));
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("empty");
	});

	test("a finished task reports has finished, not success", async () => {
		const report = await steerTask(deps(), target({ state: "done" }));
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.reason).toContain("has finished");
			expect(report.reason).toContain("state: done");
			expect(report.reason).toContain("pueue:42");
		}
	});

	test("a killed task is refused as finished, not as an unknown target", async () => {
		const report = await steerTask(deps(), target({ state: "killed" }));
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.reason).toContain("has finished");
			expect(report.reason).toContain("state: killed");
			expect(report.reason).toContain("pueue:42");
		}
	});

	test("a shell job is refused as not-a-subagent, distinct from a missing inbox", async () => {
		const report = await steerTask(deps(), target({ subagentAgent: undefined }));
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.reason).toContain("not a subagent");
			expect(report.reason).toContain("no model turn");
		}
	});

	test("a subagent with no recorded inbox is refused with that reason", async () => {
		const report = await steerTask(deps(), target({ controlInbox: undefined }));
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("no recorded control inbox");
	});

	test("a missing inbox directory is refused, naming the state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const gone = join(dir, "never-created.inbox");
			const report = await steerTask(deps(), target({ controlInbox: gone }));
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.reason).toContain("missing");
		} finally {
			cleanup();
		}
	});

	test("a closed inbox is refused, naming the state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			closeControlInbox(dir);
			const report = await steerTask(deps(), target({ controlInbox: dir }));
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.reason).toContain("closed");
		} finally {
			cleanup();
		}
	});
});

describe("steerTask delivery", () => {
	test("queued disposition is reported when the child confirms it", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await steerTask(
				deps({
					readLog: async () => logWithDisposition(await laneRequestId(dir), "queued"),
				}),
				target({ controlInbox: dir }),
			);
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("queued");
		} finally {
			cleanup();
		}
	});

	test("handled disposition is reported distinctly from queued", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await steerTask(
				deps({
					readLog: async () => logWithDisposition(await laneRequestId(dir), "handled"),
				}),
				target({ controlInbox: dir }),
			);
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("handled");
		} finally {
			cleanup();
		}
	});

	test("a session refusal surfaced in the log is reported as refused with the reason", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await steerTask(
				deps({
					readLog: async () =>
						`noise\n${STEER_LOG_MARKER} steer ${await laneRequestId(dir)} refused: no model configured\n`,
				}),
				target({ controlInbox: dir }),
			);
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.reason).toContain("no model configured");
		} finally {
			cleanup();
		}
	});

	test("an unobserved outcome within the deadline reports pending, not success-by-guess", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await steerTask(deps(), target({ controlInbox: dir }));
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("pending");
		} finally {
			cleanup();
		}
	});

	test("C3: a throwing readLog dep degrades to pending, never escapes after submit", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await steerTask(
				deps({
					readLog: async () => { throw new Error("pueue log timed out"); },
				}),
				target({ controlInbox: dir }),
			);
			// The request was committed to the inbox before the poll; a throwing
			// log read must not escape and make the caller retry with a fresh id
			// (the duplicate guard misses it) — one user action becomes two.
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("pending");
			// The request actually landed — it was not silently dropped.
			const { readdirSync } = await import("node:fs");
			const files = readdirSync(join(dir, "steer")).filter((n) => n.endsWith(".json"));
			expect(files).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("the request actually lands in the steer lane", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			await steerTask(deps(), target({ controlInbox: dir }));
			const { readdirSync, readFileSync } = await import("node:fs");
			const files = readdirSync(join(dir, "steer")).filter((n) => n.endsWith(".json"));
			expect(files).toHaveLength(1);
			const req = JSON.parse(readFileSync(join(dir, "steer", files[0]!), "utf8")) as { kind: string; message: string };
			expect(req.kind).toBe("steer");
			expect(req.message).toBe("focus on the parser");
		} finally {
			cleanup();
		}
	});
});

describe("parseSteerLogLine", () => {
	test("finds the disposition for the exact request id only", () => {
		const log = [
			`${STEER_LOG_MARKER} steer req-a disposition=queued :: one`,
			`${STEER_LOG_MARKER} steer req-ab disposition=handled :: two`,
		].join("\n");
		expect(parseSteerLogLine(log, "req-a")).toEqual({ kind: "disposition", value: "queued" });
		expect(parseSteerLogLine(log, "req-ab")).toEqual({ kind: "disposition", value: "handled" });
		expect(parseSteerLogLine(log, "req-missing")).toBeUndefined();
	});

	test("a refused line carries its reason", () => {
		const log = `${STEER_LOG_MARKER} steer req-x refused: extension command not allowed`;
		expect(parseSteerLogLine(log, "req-x")).toEqual({ kind: "refused", reason: "extension command not allowed" });
	});
});

describe("followUpTask (#100)", () => {
	function logWithFollowUpDisposition(requestId: string, disposition: string): string {
		return `noise\n${FOLLOW_UP_LOG_MARKER} follow-up ${requestId} disposition=${disposition} :: hello\nmore noise`;
	}

	async function laneRequestId(dir: string): Promise<string> {
		const { readdirSync, readFileSync } = await import("node:fs");
		const files = readdirSync(join(dir, "follow-up")).filter((n) => n.endsWith(".json"));
		if (files.length === 0) return "";
		const req = JSON.parse(readFileSync(join(dir, "follow-up", files[0]!), "utf8")) as { id: string };
		return req.id;
	}

	test("an empty message is refused before any inbox work", async () => {
		const report = await followUpTask(deps(), target({ message: "   " }));
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("empty");
	});

	test("a finished task is refused with a reason naming the finished state", async () => {
		const report = await followUpTask(deps(), target({ state: "done" }));
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.reason).toContain("done");
			expect(report.reason).toContain("pueue:42");
		}
	});

	test("a shell job is refused as not-a-subagent", async () => {
		const report = await followUpTask(deps(), target({ subagentAgent: undefined }));
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("not a subagent");
	});

	test("a missing inbox is refused, naming the state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await followUpTask(deps(), target({ controlInbox: join(dir, "never-created.inbox") }));
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.reason).toContain("missing");
		} finally {
			cleanup();
		}
	});

	test("a closed inbox is refused, naming the state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			closeControlInbox(dir);
			const report = await followUpTask(deps(), target({ controlInbox: dir }));
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.reason).toContain("closed");
		} finally {
			cleanup();
		}
	});

	test("queued disposition is reported when the child's own marker confirms it", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await followUpTask(
				deps({ readLog: async () => logWithFollowUpDisposition(await laneRequestId(dir), "queued") }),
				target({ controlInbox: dir }),
			);
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("queued");
		} finally {
			cleanup();
		}
	});

	test("a steer marker line never confirms a follow-up", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { readdirSync, readFileSync } = await import("node:fs");
			// The steer marker must carry the SECOND call's follow-up id.
			// Using an earlier id would make the poll miss on the id alone,
			// so the test would pass even if the parser wrongly accepted
			// steer markers — it would no longer prove lane isolation.
			const firstId = await (async () => {
				await followUpTask(deps(), target({ controlInbox: dir }));
				return laneRequestId(dir);
			})();
			const secondCallId = async (): Promise<string> => {
				const files = readdirSync(join(dir, "follow-up"))
					.filter((n) => n.endsWith(".json"))
					.map((n) => {
						const req = JSON.parse(readFileSync(join(dir, "follow-up", n), "utf8")) as { id: string };
						return req.id;
					});
				// The second call's request is the one that was not there
				// before it.
				return files.find((id) => id !== firstId) ?? "";
			};
			const report = await followUpTask(
				deps({
					readLog: async () => `${STEER_LOG_MARKER} steer ${await secondCallId()} disposition=queued :: x`,
				}),
				target({ controlInbox: dir }),
			);
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("pending");
		} finally {
			cleanup();
		}
	});

	test("an unobserved outcome within the deadline reports pending, not guessed success", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const report = await followUpTask(deps(), target({ controlInbox: dir }));
			expect(report.ok).toBe(true);
			if (report.ok) expect(report.outcome).toBe("pending");
		} finally {
			cleanup();
		}
	});

	test("the request lands in the follow-up lane, not the steer lane", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			await followUpTask(deps(), target({ controlInbox: dir }));
			const { readdirSync, readFileSync } = await import("node:fs");
			const files = readdirSync(join(dir, "follow-up")).filter((n) => n.endsWith(".json"));
			expect(files).toHaveLength(1);
			const req = JSON.parse(readFileSync(join(dir, "follow-up", files[0]!), "utf8")) as { kind: string; message: string };
			expect(req.kind).toBe("follow-up");
			expect(req.message).toBe("focus on the parser");
			// Nothing landed in the steer lane.
			const { listControlInbox } = await import("./control-inbox.ts");
			expect(listControlInbox(dir).requests.map((r) => r.kind)).toEqual(["follow-up"]);
		} finally {
			cleanup();
		}
	});
});

describe("parseFollowUpLogLine", () => {
	test("finds the disposition for the exact request id only", () => {
		const log = [
			`${FOLLOW_UP_LOG_MARKER} follow-up req-a disposition=queued :: one`,
			`${FOLLOW_UP_LOG_MARKER} follow-up req-ab disposition=handled :: two`,
		].join("\n");
		expect(parseFollowUpLogLine(log, "req-a")).toEqual({ kind: "disposition", value: "queued" });
		expect(parseFollowUpLogLine(log, "req-ab")).toEqual({ kind: "disposition", value: "handled" });
		expect(parseFollowUpLogLine(log, "req-missing")).toBeUndefined();
	});

	test("a refused line carries its reason", () => {
		const log = `${FOLLOW_UP_LOG_MARKER} follow-up req-x refused: inbox is closed`;
		expect(parseFollowUpLogLine(log, "req-x")).toEqual({ kind: "refused", reason: "inbox is closed" });
	});
});

describe("controlInboxStatus (#101)", () => {
	test("reports pending counts per lane, existence and closed state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt, submitControlRequest } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			submitControlRequest(dir, { kind: "steer", message: "one", id: "s-1", timestamp: 1 });
			submitControlRequest(dir, { kind: "steer", message: "two", id: "s-2", timestamp: 2 });
			submitControlRequest(dir, { kind: "follow-up", message: "three", id: "f-1", timestamp: 3 });
			const report = controlInboxStatus({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(report.ok).toBe(true);
			if (report.ok) {
				expect(report.inbox).toBe(dir);
				expect(report.exists).toBe(true);
				expect(report.closed).toBe(false);
				expect(report.pendingSteer).toBe(2);
				expect(report.pendingFollowUp).toBe(1);
				expect(report.rejected).toBe(0);
			}
		} finally {
			cleanup();
		}
	});

	test("a closed inbox reports closed with its pending counts intact", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt, submitControlRequest } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			submitControlRequest(dir, { kind: "steer", message: "pending", id: "s-1", timestamp: 1 });
			closeControlInbox(dir);
			const report = controlInboxStatus({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(report.ok).toBe(true);
			if (report.ok) {
				expect(report.closed).toBe(true);
				expect(report.pendingSteer).toBe(1);
			}
		} finally {
			cleanup();
		}
	});

	test("a missing inbox directory reports exists=false, not an error", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const gone = join(dir, "never-created.inbox");
			const report = controlInboxStatus({ numericId: 7, subagentAgent: "scout", controlInbox: gone });
			expect(report.ok).toBe(true);
			if (report.ok) {
				expect(report.exists).toBe(false);
				expect(report.closed).toBe(false);
				expect(report.pendingSteer).toBe(0);
				expect(report.pendingFollowUp).toBe(0);
			}
		} finally {
			cleanup();
		}
	});

	test("a shell task reports not-a-subagent rather than erroring", () => {
		const report = controlInboxStatus({ numericId: 9 });
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("not a subagent");
	});

	test("a subagent with no recorded inbox reports that fact", () => {
		const report = controlInboxStatus({ numericId: 9, subagentAgent: "scout" });
		expect(report.ok).toBe(false);
		if (!report.ok) expect(report.reason).toContain("no recorded control inbox");
	});
});

describe("runPeerIdentity (#219)", () => {
	const IDENTITY = {
		instanceId: "a".repeat(32),
		sessionId: "01a22246-fd9d-7328-af1a-3b4d2e0a8a70",
		name: "01a22246",
	};

	test("a published identity comes back with its inbox", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt } = await import("./control-inbox.ts");
			const { publishRunIdentity } = await import("./run-identity.ts");
			createControlInboxAt(dir);
			publishRunIdentity(dir, IDENTITY);
			const report = runPeerIdentity({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(report.ok).toBe(true);
			if (report.ok) {
				expect(report.inbox).toBe(dir);
				expect(report.identity).toEqual(IDENTITY);
			}
		} finally {
			cleanup();
		}
	});

	test("a shell task is refused as not-a-subagent", () => {
		const report = runPeerIdentity({ numericId: 9 });
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.cause).toBe("not-a-subagent");
			expect(report.reason).toContain("no control inbox");
		}
	});

	test("a subagent with no recorded inbox reports that fact", () => {
		const report = runPeerIdentity({ numericId: 9, subagentAgent: "scout" });
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.cause).toBe("no-inbox-recorded");
			expect(report.reason).toContain("no recorded control inbox");
		}
	});

	test("a recorded but absent inbox reports no-inbox", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const gone = join(dir, "never-created.inbox");
			const report = runPeerIdentity({ numericId: 7, subagentAgent: "scout", controlInbox: gone });
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.cause).toBe("no-inbox");
		} finally {
			cleanup();
		}
	});

	test("an open inbox with no identity yet reports not-published", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			const report = runPeerIdentity({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.cause).toBe("not-published");
		} finally {
			cleanup();
		}
	});

	test("a closed inbox with no identity reports closed", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			closeControlInbox(dir);
			const report = runPeerIdentity({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(report.ok).toBe(false);
			if (!report.ok) expect(report.cause).toBe("closed");
		} finally {
			cleanup();
		}
	});
});

describe("cancelControlInbox (#101)", () => {
	test("closing the inbox makes every subsequent request fail naming the closed state", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt, submitControlRequest } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			const cancel = cancelControlInbox({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(cancel.ok).toBe(true);
			if (cancel.ok) expect(cancel.alreadyClosed).toBe(false);
			const refused = submitControlRequest(dir, { kind: "steer", message: "late", id: "s-9", timestamp: 9 });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.reason).toContain("inbox is closed");
			// A second cancel reports the already-closed state, not an error.
			const again = cancelControlInbox({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			expect(again.ok).toBe(true);
			if (again.ok) expect(again.alreadyClosed).toBe(true);
		} finally {
			cleanup();
		}
	});

	test("already-pending requests are not retracted by cancel", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const { createControlInboxAt, submitControlRequest, consumeControlInbox } = await import("./control-inbox.ts");
			createControlInboxAt(dir);
			submitControlRequest(dir, { kind: "follow-up", message: "queued before cancel", id: "f-1", timestamp: 1 });
			cancelControlInbox({ numericId: 7, subagentAgent: "scout", controlInbox: dir });
			const { requests } = consumeControlInbox(dir);
			expect(requests.map((r) => r.id)).toEqual(["f-1"]);
		} finally {
			cleanup();
		}
	});

	test("a shell task reports not-a-subagent rather than erroring", () => {
		const cancel = cancelControlInbox({ numericId: 9 });
		expect(cancel.ok).toBe(false);
		if (!cancel.ok) expect(cancel.reason).toContain("not a subagent");
	});

	test("a subagent with no recorded inbox reports that fact", () => {
		const cancel = cancelControlInbox({ numericId: 9, subagentAgent: "scout" });
		expect(cancel.ok).toBe(false);
		if (!cancel.ok) expect(cancel.reason).toContain("no recorded control inbox");
	});

	test("a missing inbox directory reports missing rather than creating one", async () => {
		const { dir, cleanup } = tmpDir();
		try {
			const gone = join(dir, "never-created.inbox");
			const cancel = cancelControlInbox({ numericId: 7, subagentAgent: "scout", controlInbox: gone });
			expect(cancel.ok).toBe(false);
			if (!cancel.ok) expect(cancel.reason).toContain("missing");
			const { existsSync } = await import("node:fs");
			expect(existsSync(gone)).toBe(false);
		} finally {
			cleanup();
		}
	});
});
