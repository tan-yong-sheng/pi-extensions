import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PROBE_DIR } from "./managed.ts";
import { walkSourceFiles } from "./source-tree.ts";

const ROOT = path.resolve(import.meta.dir, "..");

/** Build a throwaway tree of empty files and hand back its root. */
function fixture(files: string[]): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "source-tree-"));
	for (const rel of files) {
		const full = path.join(dir, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, "");
	}
	return dir;
}

describe("source-tree walker", () => {
	test("collects .ts sources, skipping directories that are not this checkout's source", () => {
		const dir = fixture([
			"a.ts",
			"sub/b.ts",
			"sub/deep/c.ts",
			"node_modules/dep.ts",
			".git/e.ts",
			".lavish/f.ts",
			".worktrees/sibling-repo/g.ts",
			"sub/.worktrees/nested-sibling/h.ts",
			`${PROBE_DIR}/probe-0.ts`,
			"notes.md",
		]);
		try {
			expect(walkSourceFiles(dir).sort()).toEqual(["a.ts", "sub/b.ts", "sub/deep/c.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the probe directory is matched by basename, not by its ROOT-relative path", () => {
		// The copies this walker replaced compared `entry` (a basename) against
		// PROBE_DIR ("lib/.probes"), which never matched — so a crashed
		// sdk-watch run's leftover probe files were walked as owned source.
		expect(PROBE_DIR).toContain("/");
		const dir = fixture([`${PROBE_DIR}/probe-0.ts`, "lib/keep.ts"]);
		try {
			expect(walkSourceFiles(dir)).toEqual(["lib/keep.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("other extensions can be collected with the same skip list", () => {
		const dir = fixture(["docs/a.md", ".worktrees/sibling-repo/b.md", "c.ts"]);
		try {
			expect(walkSourceFiles(dir, { ext: ".md" })).toEqual(["docs/a.md"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("no caller re-grows a private copy of this walk", () => {
		// Four hand-maintained copies had already drifted from each other.
		// A fifth would silently reintroduce the drift this module removes.
		const callers = [
			"lib/sdk-gate.ts",
			"lib/sdk-watch.ts",
			"lib/source-hygiene.test.ts",
			"lib/docs-match-code.test.ts",
		];
		for (const rel of callers) {
			const src = fs.readFileSync(path.join(ROOT, rel), "utf-8");
			expect(src).toContain('from "./source-tree.ts"');
			expect(src).not.toContain("readdirSync");
		}
	});
});
