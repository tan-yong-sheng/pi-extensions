import { describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGh } from "./gh-runner.ts";

function withGhEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
	const previous = process.env.PI_PR_GUARD_GH;
	process.env.PI_PR_GUARD_GH = value;
	return fn().finally(() => {
		if (previous === undefined) delete process.env.PI_PR_GUARD_GH;
		else process.env.PI_PR_GUARD_GH = previous;
	});
}

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "gh-runner-"));
}

describe("runGh", () => {
	it("honors PI_PR_GUARD_GH and merges per-call env", async () => {
		const dir = tempDir();
		try {
			const bin = join(dir, "fake-gh");
			writeFileSync(bin, '#!/bin/sh\nprintf "%s|%s" "${GH_HOST:-}" "$1"\n', { mode: 0o755 });
			chmodSync(bin, 0o755);

			await withGhEnv(bin, async () => {
				const res = await runGh(["api", "repos/x"], dir, {
					env: { GH_HOST: "ghe.example" },
					timeoutMs: 1000,
				});
				expect(res.ok).toBe(true);
				expect(res.stdout).toBe("ghe.example|api");
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("surfaces the spawn error when gh cannot be executed", async () => {
		const dir = tempDir();
		try {
			await withGhEnv(join(dir, "missing-gh"), async () => {
				const res = await runGh(["version"], dir, { timeoutMs: 1000 });
				expect(res.ok).toBe(false);
				expect(res.stderr).toMatch(/ENOENT|missing-gh/);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("times out a hanging gh instead of waiting forever", async () => {
		const dir = tempDir();
		try {
			const bin = join(dir, "fake-gh");
			const marker = join(dir, "started");
			// The marker proves the script actually ran: on a noexec mount the
			// spawn fails EACCES before the shell starts, and the timeout
			// assertions below would pass on a guard that never ran.
			writeFileSync(bin, `#!/bin/sh\ntouch "${marker}"\nsleep 5\n`, { mode: 0o755 });
			chmodSync(bin, 0o755);

			await withGhEnv(bin, async () => {
				const res = await runGh(["version"], dir, { timeoutMs: 200 });
				expect(res.ok).toBe(false);
				// A timeout kill reports no exit code; a spawn failure would.
				expect(res.code).toBeNull();
				expect(res.stderr).not.toMatch(/ENOENT|missing-gh/);
				expect(existsSync(marker)).toBe(true);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
