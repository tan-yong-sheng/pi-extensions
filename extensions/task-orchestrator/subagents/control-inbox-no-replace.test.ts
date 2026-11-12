import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A3 (#107): claimFile's rename() fallback could silently overwrite an
// existing destination when link(2) failed with a non-EEXIST error. The fix
// removes the fallback: a non-EEXIST link failure now fails the claim and
// leaves the source pending.
//
// This test runs the scenario in a CHILD bun process, not via mock.module:
// mock.module("node:fs") is process-wide in bun test (not per-file) and
// leaks into whichever test file runs next, hanging it. The child script
// patches fs.linkSync through require() before importing control-inbox.ts,
// which is fully isolated from the suite's module registry.

const CONTROL_INBOX_PATH = fileURLToPath(new URL("./control-inbox.ts", import.meta.url));

type A3Outcome = {
	submitOk: boolean;
	requestCount: number;
	destContent: string;
	lanePending: boolean;
};

function runA3Child(): A3Outcome {
	// The child patches fs.linkSync to throw EPERM (simulating "link(2)
	// unavailable") via require(), then imports control-inbox.ts and drives
	// one consume pass over an inbox whose consumed destination already
	// exists. It prints a single RESULT:<json> line for the parent to parse.
	const script = [
		'import { createRequire } from "node:module";',
		"const require = createRequire(import.meta.url);",
		'const fs = require("node:fs");',
		"fs.linkSync = () => { const e = new Error(\"link unavailable\"); e.code = \"EPERM\"; throw e; };",
		`const { consumeControlInbox, createControlInboxAt, submitControlRequest } = await import(${JSON.stringify(CONTROL_INBOX_PATH)});`,
		'const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } = fs;',
		'const { tmpdir } = require("node:os");',
		'const { join } = require("node:path");',
		'const dir = mkdtempSync(join(tmpdir(), "a3-child-"));',
		"createControlInboxAt(dir);",
		'submitControlRequest(dir, { kind: "steer", message: "do it", id: "race-id", timestamp: 4242 });',
		'const name = "4242-race-id.json";',
		'const consumedDir = join(dir, "consumed", "steer");',
		"mkdirSync(consumedDir, { recursive: true });",
		'const dest = join(consumedDir, name);',
		'writeFileSync(dest, "ORIGINAL");',
		"const result = consumeControlInbox(dir);",
		"const out = {",
		"	submitOk: true,",
		"	requestCount: result.requests.length,",
		'	destContent: readFileSync(dest, "utf8"),',
		'	lanePending: existsSync(join(dir, "steer", name)),',
		"};",
		'console.log("RESULT:" + JSON.stringify(out));',
		"rmSync(dir, { recursive: true, force: true });",
	].join("\n");

	const dir = mkdtempSync(join(tmpdir(), "a3-runner-"));
	const scriptPath = join(dir, "a3-child.ts");
	writeFileSync(scriptPath, script);
	try {
		const result = spawnSync("bun", [scriptPath], { encoding: "utf8", timeout: 20_000 });
		const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT:"));
		if (!line) {
			throw new Error(`child produced no RESULT line; stdout=${result.stdout} stderr=${result.stderr} status=${result.status}`);
		}
		return JSON.parse(line.slice("RESULT:".length)) as A3Outcome;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("control inbox: claim with link(2) unavailable (#107 A3)", () => {
	test("a non-EEXIST link failure does not overwrite an existing consumed file", () => {
		const out = runA3Child();
		// The request is NOT delivered: the claim failed rather than
		// overwriting the existing consumed file.
		expect(out.requestCount).toBe(0);
		// The pre-existing consumed file is untouched.
		expect(out.destContent).toBe("ORIGINAL");
		// The lane file is still pending for the next pass.
		expect(out.lanePending).toBe(true);
	});
});
