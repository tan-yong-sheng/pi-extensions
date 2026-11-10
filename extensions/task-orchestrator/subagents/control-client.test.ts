import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeControlInbox } from "./control-inbox.ts";
import {
	FOLLOW_UP_LOG_MARKER,
	followUpTask,
	parseFollowUpLogLine,
	parseSteerLogLine,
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

	test("a finished task reports no longer running, not success", async () => {
		const report = await steerTask(deps(), target({ state: "done" }));
		expect(report.ok).toBe(false);
		if (!report.ok) {
			expect(report.reason).toContain("no longer running");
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
			const id = await (async () => {
				await followUpTask(deps(), target({ controlInbox: dir }));
				return laneRequestId(dir);
			})();
			// The child's STEER marker for the same id must not satisfy the
			// follow-up poll — the lanes are distinct protocols.
			const report = await followUpTask(
				deps({ readLog: async () => `${STEER_LOG_MARKER} steer ${id} disposition=queued :: x` }),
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
