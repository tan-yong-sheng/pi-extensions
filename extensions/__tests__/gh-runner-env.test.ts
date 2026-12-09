/**
 * The advisory `gh` defaults must forward the per-call environment.
 *
 * `AdvisoryGhRunner` takes an optional third `env` argument, so a runner
 * that only forwards `(args, cwd)` drops it. TypeScript accepts the
 * shorter arrow, so the loss is silent: `gh` would run with the wrong
 * environment instead of failing to compile. These tests pin the
 * forwarding for every hook that shares the runner.
 *
 * The probe is a fake `gh` that prints one environment variable. PI_PR_GUARD_GH
 * picks the binary, but it is read from `process.env`, so the probe
 * variable travels through the per-call `env` instead.
 */
import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunGh as prBodyRunGh } from "../pr-body-check.ts";
import { defaultRunGh as prCiRunGh } from "../pr-ci-notice.ts";
import { defaultRunGh as issueTemplateRunGh } from "../issue-template-gate.ts";

const PROBE_VAR = "PI_GH_ENV_PROBE";

/** A fake `gh` that prints $PROBE_VAR, so the test can see what env reached it. */
function fakeGh(): { dir: string; bin: string } {
	const dir = mkdtempSync(join(tmpdir(), "gh-env-"));
	const bin = join(dir, "gh");
	writeFileSync(bin, `#!/bin/sh\nprintf '%s' "$${PROBE_VAR}"\n`);
	chmodSync(bin, 0o755);
	process.env.PI_PR_GUARD_GH = bin;
	return { dir, bin };
}

/** Remove the temp dir and restore PI_PR_GUARD_GH to whatever it was. */
function restore(saved: string | undefined, dir: string): void {
	if (saved === undefined) delete process.env.PI_PR_GUARD_GH;
	else process.env.PI_PR_GUARD_GH = saved;
	rmSync(dir, { recursive: true, force: true });
}

describe("advisory gh defaults forward env", () => {
	it("pr-body-check's default forwards env to gh", async () => {
		const saved = process.env.PI_PR_GUARD_GH;
		const { dir } = fakeGh();
		try {
			const result = await prBodyRunGh(["--version"], "/tmp", { [PROBE_VAR]: "body" });
			expect(result.stdout).toBe("body");
		} finally {
			restore(saved, dir);
		}
	});

	it("pr-ci-notice's default forwards env to gh", async () => {
		const saved = process.env.PI_PR_GUARD_GH;
		const { dir } = fakeGh();
		try {
			const result = await prCiRunGh(["--version"], "/tmp", { [PROBE_VAR]: "ci" });
			expect(result.stdout).toBe("ci");
		} finally {
			restore(saved, dir);
		}
	});

	it("issue-template-gate's default forwards env to gh", async () => {
		const saved = process.env.PI_PR_GUARD_GH;
		const { dir } = fakeGh();
		try {
			const result = await issueTemplateRunGh(["--version"], "/tmp", { [PROBE_VAR]: "issue" });
			expect(result.stdout).toBe("issue");
		} finally {
			restore(saved, dir);
		}
	});
});
