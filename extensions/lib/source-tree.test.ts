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
			".tmp/scratch.ts",
			"notes.md",
		]);
		try {
			expect(walkSourceFiles(dir).sort()).toEqual(["a.ts", "sub/b.ts", "sub/deep/c.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the scratch directory is excluded by its path, not by its basename at any depth", () => {
		// `.tmp/` at the root is scratch space, but a committed
		// `plugins/.tmp/` is real source and must still be scanned.
		const dir = fixture([".tmp/scratch.ts", "plugins/.tmp/real.ts"]);
		try {
			expect(walkSourceFiles(dir).sort()).toEqual(["plugins/.tmp/real.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the probe directory is excluded by its path, not by its basename at any depth", () => {
		// The copies this walker replaced compared `entry` (a basename) against
		// PROBE_DIR ("lib/.probes"), which never matched — so a crashed
		// sdk-watch run's leftover probe files were walked as owned source.
		// Excluding the basename at every depth over-corrects: it also drops
		// real source from an unrelated nested `.probes/` directory.
		expect(PROBE_DIR).toContain("/");
		const dir = fixture([
			`${PROBE_DIR}/probe-0.ts`,
			`${PROBE_DIR}/nested/deep.ts`,
			"lib/keep.ts",
			"plugins/.probes/real.ts",
			"plugins/keep.ts",
		]);
		try {
			expect(walkSourceFiles(dir).sort()).toEqual([
				"lib/keep.ts",
				"plugins/.probes/real.ts",
				"plugins/keep.ts",
			]);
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

	test("a symlinked file is not returned, so a link cannot point at source outside the tree", () => {
		// A link to a .ts file is not a directory under lstat, so without an
		// explicit link check it falls through to the extension test and its
		// target's bytes are read as this checkout's source.
		const dir = fixture(["real/a.ts"]);
		const outside = fixture(["outside.ts"]);
		try {
			fs.symlinkSync(path.join(outside, "outside.ts"), path.join(dir, "alias.ts"));
			expect(walkSourceFiles(dir)).toEqual(["real/a.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	test("dangling and self-referential links are skipped, not returned or thrown out of", () => {
		// Distinct failure modes from a valid link's: under statSync a dangling
		// link raises ENOENT and a self-referential one raises ELOOP, either of
		// which takes the whole scan down. Under lstat both are just link
		// entries that are never followed.
		const dir = fixture(["real/a.ts"]);
		try {
			fs.symlinkSync(path.join(dir, "missing.ts"), path.join(dir, "dangling.ts"));
			fs.symlinkSync(path.join(dir, "self.ts"), path.join(dir, "self.ts"));
			expect(walkSourceFiles(dir)).toEqual(["real/a.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a symlinked directory is not followed, so a link cannot kill or widen the scan", () => {
		// statSync resolves links: a link to an ancestor recursed until ELOOP
		// threw out of the scan, and a link out of the tree made the walk
		// return files that are not this checkout's.
		const dir = fixture(["real/a.ts"]);
		const outside = fixture(["outside.ts"]);
		try {
			fs.symlinkSync(dir, path.join(dir, "loop"));
			fs.symlinkSync(outside, path.join(dir, "linkout"));
			expect(walkSourceFiles(dir).sort()).toEqual(["real/a.ts"]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});
});
