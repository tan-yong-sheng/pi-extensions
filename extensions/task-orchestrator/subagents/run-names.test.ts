import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { recordRunName, runNamesForSession } from "./run-names.ts";

// Explicit temp paths keep these tests off the shared pi-bg-tasks store, so
// they cannot read or disturb another test's rows.
const dirs: string[] = [];
function tempPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "run-names-"));
	dirs.push(dir);
	return join(dir, "runnames.json");
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("run names", () => {
	test("records and reads back a dispatched run's agent name", () => {
		const path = tempPath();
		recordRunName("session-1", "audit-helper", path);
		expect(runNamesForSession("session-1", path)).toEqual(["audit-helper"]);
	});

	test("ignores shell tasks and unknown sessions", () => {
		const path = tempPath();
		recordRunName("session-1", undefined, path);
		recordRunName("session-1", "", path);
		recordRunName(undefined, "audit-helper", path);
		expect(runNamesForSession("session-1", path)).toEqual([]);
		expect(runNamesForSession(undefined, path)).toEqual([]);
	});

	test("dedupes names and keeps the newest first", () => {
		const path = tempPath();
		recordRunName("session-1", "scout", path);
		recordRunName("session-1", "audit-helper", path);
		recordRunName("session-1", "scout", path);
		expect(runNamesForSession("session-1", path)).toEqual(["scout", "audit-helper"]);
	});

	test("scopes names per session", () => {
		const path = tempPath();
		recordRunName("session-1", "scout", path);
		recordRunName("session-2", "audit-helper", path);
		expect(runNamesForSession("session-1", path)).toEqual(["scout"]);
		expect(runNamesForSession("session-2", path)).toEqual(["audit-helper"]);
	});

	test("survives a corrupt or missing file", () => {
		const path = tempPath();
		expect(runNamesForSession("session-1", path)).toEqual([]);
		writeFileSync(path, "not json");
		expect(runNamesForSession("session-1", path)).toEqual([]);
		recordRunName("session-1", "scout", path);
		expect(runNamesForSession("session-1", path)).toEqual(["scout"]);
	});

	test("a name recorded for a session makes its stem recognisable", () => {
		const path = tempPath();
		recordRunName("sender-session", "audit-helper", path);
		// The control-channel gate unions registry names with these, so an
		// inline agent's stem opens the task read even though the registry
		// never lists it.
		const names = runNamesForSession("sender-session", path);
		expect(names).toContain("audit-helper");
	});
});
