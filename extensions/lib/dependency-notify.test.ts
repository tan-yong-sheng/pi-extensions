import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	createDependencyReporter,
	missingDependencyMessage,
	type MissingDependency,
} from "./dependency-notify.ts";
import { findBinaryDependency } from "./binary-deps.ts";

function ctx(sessionId?: string): ExtensionContext {
	return {
		cwd: "/repo",
		hasUI: true,
		signal: undefined,
		ui: { notify: () => {} },
		...(sessionId === undefined
			? {}
			: { sessionManager: { getSessionId: () => sessionId } }),
	} as unknown as ExtensionContext;
}

function reporter(deliver: (message: string) => void = () => {}) {
	return createDependencyReporter({ consumer: "test guard", deliver: (_ctx, message) => deliver(message) });
}

const GIT: MissingDependency = { name: "git" };

describe("missingDependencyMessage", () => {
	it("uses the contract's degrade mode and source for a known binary", () => {
		const message = missingDependencyMessage("test guard", GIT);
		expect(message).toContain("test guard: `git` was not found, so guards cannot measure a diff");
		expect(message).toContain("Install git: https://github.com/git/git.");
	});

	it("lowercases a sentence-case degrade mode but keeps an acronym's casing", () => {
		expect(missingDependencyMessage("test guard", { name: "pueue" })).toContain(
			"so background tasks do not start",
		);
		expect(missingDependencyMessage("test guard", { name: "dcg" })).toContain("so FAIL-OPEN:");
	});

	it("lets the caller state its own impact, hint, and install target", () => {
		const message = missingDependencyMessage("test guard", {
			name: "gh",
			impact: "the base branch cannot be discovered; push is allowed",
			hint: "For a stacked PR set PI_PR_SIZE_BASE.",
			install: "https://github.com/cli/cli#installation",
		});
		expect(message).toBe(
			"test guard: `gh` was not found, so the base branch cannot be discovered; push is allowed. " +
				"For a stacked PR set PI_PR_SIZE_BASE. " +
				"Install gh: https://github.com/cli/cli#installation.",
		);
	});

	it("falls back to a generic impact and omits the install line for an unknown binary", () => {
		const message = missingDependencyMessage("test guard", { name: "not-a-real-binary" });
		expect(message).toBe("test guard: `not-a-real-binary` was not found, so the extension cannot run.");
		expect(message).not.toContain("Install");
	});

	it("does not double the period an impact or hint already carries", () => {
		const message = missingDependencyMessage("test guard", {
			name: "pueue",
			impact: "Background tasks do not start; the task-orchestrator surface reports no backend.",
			hint: "Install Pueue and ensure both binaries are on PATH.",
		});
		expect(message).not.toContain("..");
		expect(message).toContain("reports no backend. Install Pueue and ensure both binaries are on PATH.");
	});
});

describe("createDependencyReporter", () => {
	it("reports a missing binary once, however often it is asked", () => {
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));
		const context = ctx();

		deps.report(context, GIT);
		deps.report(context, GIT);
		deps.report(context, { name: "gh" });

		expect(delivered).toHaveLength(2);
		expect(delivered[0]).toContain("`git` was not found");
		expect(delivered[1]).toContain("`gh` was not found");
	});

	it("does not report a binary that resolves", () => {
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));

		expect(deps.resolve(ctx(), GIT, { resolve: () => "/usr/bin/git" })).toBe("/usr/bin/git");
		expect(delivered).toEqual([]);
	});

	it("reports a miss from resolve and does not repeat it", () => {
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));
		const context = ctx();

		expect(deps.resolve(context, GIT, { resolve: () => null })).toBeNull();
		expect(deps.resolve(context, GIT, { resolve: () => null })).toBeNull();
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toContain("`git` was not found");
	});

	it("starts clean for a new reporter, so a reload can report again", () => {
		const delivered: string[] = [];
		const first = reporter((message) => delivered.push(message));
		first.report(ctx(), GIT);
		reporter((message) => delivered.push(message)).report(ctx(), GIT);
		expect(delivered).toHaveLength(2);
	});

	it("reports again in a new session, so /new does not hide a missing binary", () => {
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));

		deps.report(ctx("session-1"), GIT);
		deps.report(ctx("session-1"), GIT);
		expect(delivered).toHaveLength(1);

		// `/new` starts a new session with the same extension loaded: the
		// binary is still missing, so the new session has to be told.
		deps.report(ctx("session-2"), GIT);
		expect(delivered).toHaveLength(2);
	});
});

describe("createDependencyReporter default resolution", () => {
	// Read the override name from the contract instead of repeating it here:
	// the contract is the one place an env-var name is allowed to live.
	const envVar = findBinaryDependency("git")?.envVar;
	if (!envVar) throw new Error("the git dependency has no env-var override");
	const original = process.env[envVar];
	const created: string[] = [];

	afterEach(() => {
		if (original === undefined) delete process.env[envVar];
		else process.env[envVar] = original;
		for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function executable(): string {
		const dir = mkdtempSync(join(tmpdir(), "dep-notify-"));
		created.push(dir);
		const path = join(dir, "git");
		writeFileSync(path, "#!/bin/sh\nexit 0\n");
		chmodSync(path, 0o755);
		return path;
	}

	it("honours the contract's env-var override when no resolver is injected", () => {
		process.env[envVar] = executable();
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));

		expect(deps.resolve(ctx(), GIT)).toBe(process.env[envVar]);
		expect(delivered).toEqual([]);
	});

	it("reports a miss for a binary that is nowhere on PATH", () => {
		const delivered: string[] = [];
		const deps = reporter((message) => delivered.push(message));

		expect(deps.resolve(ctx(), { name: "dep-notify-definitely-missing" })).toBeNull();
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toContain("`dep-notify-definitely-missing` was not found");
	});
});
