import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseRunIdentity,
	publishRunIdentity,
	readRunIdentity,
	resolveRunPeer,
	runIdentitySession,
	type RunIdentity,
} from "./run-identity.ts";

function tmpDir(): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "run-identity-"));
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const IDENTITY: RunIdentity = {
	instanceId: "a".repeat(32),
	sessionId: "01a22246-fd9d-7328-af1a-3b4d2e0a8a70",
	name: "01a22246",
};

describe("parseRunIdentity", () => {
	test("accepts a full identity", () => {
		expect(parseRunIdentity(IDENTITY)).toEqual(IDENTITY);
	});
	test("rejects a non-32-hex instance id", () => {
		expect(parseRunIdentity({ ...IDENTITY, instanceId: "abc" })).toBeNull();
		expect(parseRunIdentity({ ...IDENTITY, instanceId: "A".repeat(32) })).toBeNull();
	});
	test("rejects missing or empty fields", () => {
		expect(parseRunIdentity({ instanceId: IDENTITY.instanceId, sessionId: "", name: "n" })).toBeNull();
		expect(parseRunIdentity({ instanceId: IDENTITY.instanceId, sessionId: "s", name: "" })).toBeNull();
		expect(parseRunIdentity({ instanceId: IDENTITY.instanceId, sessionId: "s" })).toBeNull();
		expect(parseRunIdentity(null)).toBeNull();
		expect(parseRunIdentity([IDENTITY])).toBeNull();
	});
});

describe("publishRunIdentity", () => {
	test("writes the identity file into the inbox", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			expect(publishRunIdentity(inbox, IDENTITY)).toEqual({ ok: true });
			const raw = JSON.parse(readFileSync(join(inbox, "identity.json"), "utf8"));
			expect(raw).toEqual(IDENTITY);
		} finally {
			cleanup();
		}
	});
	test("leaves no temp file behind", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			publishRunIdentity(inbox, IDENTITY);
			expect(existsSync(join(inbox, ".identity.json.tmp-" + process.pid))).toBe(false);
		} finally {
			cleanup();
		}
	});
	test("refuses an unusable identity without throwing", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			const result = publishRunIdentity(inbox, { instanceId: "short", sessionId: "s", name: "n" });
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("unusable peer identity");
		} finally {
			cleanup();
		}
	});
	test("refuses a missing inbox without throwing", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const result = publishRunIdentity(join(dir, "missing"), IDENTITY);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.reason).toContain("control inbox does not exist");
		} finally {
			cleanup();
		}
	});
});

describe("readRunIdentity", () => {
	test("reads a published identity", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			publishRunIdentity(inbox, IDENTITY);
			const read = readRunIdentity(inbox);
			expect(read).toEqual({ ok: true, identity: IDENTITY });
		} finally {
			cleanup();
		}
	});
	test("reports no-inbox when the directory does not exist", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const read = readRunIdentity(join(dir, "missing"));
			expect(read.ok).toBe(false);
			if (!read.ok) expect(read.cause).toBe("no-inbox");
		} finally {
			cleanup();
		}
	});
	test("reports not-published while the run is open", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			const read = readRunIdentity(inbox);
			expect(read.ok).toBe(false);
			if (!read.ok) expect(read.cause).toBe("not-published");
		} finally {
			cleanup();
		}
	});
	test("reports closed when the inbox closed without an identity", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			writeFileSync(join(inbox, "CLOSED"), "");
			const read = readRunIdentity(inbox);
			expect(read.ok).toBe(false);
			if (!read.ok) expect(read.cause).toBe("closed");
		} finally {
			cleanup();
		}
	});
	test("a closed inbox still yields a published identity", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			publishRunIdentity(inbox, IDENTITY);
			writeFileSync(join(inbox, "CLOSED"), "");
			const read = readRunIdentity(inbox);
			expect(read).toEqual({ ok: true, identity: IDENTITY });
		} finally {
			cleanup();
		}
	});
	test("refuses a symlinked or oversized identity instead of following it", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			const elsewhere = join(dir, "elsewhere.json");
			writeFileSync(elsewhere, JSON.stringify(IDENTITY));
			symlinkSync(elsewhere, join(inbox, "identity.json"));
			const linked = readRunIdentity(inbox);
			expect(linked.ok).toBe(false);
			if (!linked.ok) expect(linked.cause).toBe("malformed");

			rmSync(join(inbox, "identity.json"));
			writeFileSync(join(inbox, "identity.json"), JSON.stringify({ ...IDENTITY, name: "x".repeat(5000) }));
			const oversized = readRunIdentity(inbox);
			expect(oversized.ok).toBe(false);
			if (!oversized.ok) expect(oversized.cause).toBe("malformed");
		} finally {
			cleanup();
		}
	});

	test("reports malformed for bad JSON and for missing fields", () => {
		const { dir, cleanup } = tmpDir();
		try {
			const inbox = join(dir, "inbox");
			mkdirSync(inbox);
			writeFileSync(join(inbox, "identity.json"), "{not json");
			const bad = readRunIdentity(inbox);
			expect(bad.ok).toBe(false);
			if (!bad.ok) expect(bad.cause).toBe("malformed");

			writeFileSync(join(inbox, "identity.json"), JSON.stringify({ instanceId: "abc" }));
			const fields = readRunIdentity(inbox);
			expect(fields.ok).toBe(false);
			if (!fields.ok) expect(fields.cause).toBe("malformed");
		} finally {
			cleanup();
		}
	});
});

describe("runIdentitySession", () => {
	test("maps the identity onto the session participant shape", () => {
		expect(runIdentitySession(IDENTITY)).toEqual({
			name: IDENTITY.name,
			id: IDENTITY.sessionId,
			instanceId: IDENTITY.instanceId,
		});
	});
});

describe("resolveRunPeer", () => {
	const sessions = [{ name: "parent", id: "parent-id", instanceId: "b".repeat(32) }];
	const subagents = [{ taskId: 42, agentName: "scout" }];

	test("a session target resolves to that session", () => {
		const resolved = resolveRunPeer("parent", { sessions, subagents, identityOf: () => ({ reason: "unused" }) });
		expect(resolved).toEqual({ ok: true, session: sessions[0], via: "session" });
	});

	test("a subagent id resolves through the published identity", () => {
		const resolved = resolveRunPeer("pueue:42", { sessions, subagents, identityOf: () => ({ identity: IDENTITY }) });
		expect(resolved).toEqual({
			ok: true,
			session: { name: IDENTITY.name, id: IDENTITY.sessionId, instanceId: IDENTITY.instanceId },
			via: "subagent",
		});
	});

	test("an unpublished identity is a refusal with the reason", () => {
		const resolved = resolveRunPeer("pueue:42", {
			sessions,
			subagents,
			identityOf: () => ({ reason: "the run has not published a peer identity yet" }),
		});
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) expect(resolved.reason).toContain("has not published a peer identity yet");
	});

	test("a finished run without an identity is a refusal, not an exception", () => {
		const resolved = resolveRunPeer("42", {
			sessions,
			subagents,
			identityOf: () => ({ reason: "the run finished without publishing a peer identity" }),
		});
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) expect(resolved.reason).toContain("finished without publishing");
	});

	test("an unknown target stays unknown", () => {
		const resolved = resolveRunPeer("nothing-here", { sessions, subagents, identityOf: () => ({ reason: "unused" }) });
		expect(resolved.ok).toBe(false);
		if (!resolved.ok) expect(resolved.reason).toContain("No live peer matches");
	});
});
