import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	EXISTING_WORKTREE_DIRS,
	IN_REPO_DEFAULT,
	isVolatilePath,
	isWorktreesLikeDir,
	OWNERSHIP_MARKER,
	resolveWorktreePlacement,
	type PlacementProbe,
} from "./worktree-placement";
import { defaultWorktreePaths, flattenWorktreeSlug, readExplicitWorktreeDir, validateWorktreeSlug } from "./worktree";

/** A probe over an in-memory directory set. Writability is per-path, so a test
 * can make a repo root unwritable without touching a real filesystem. */
function probeWith(input: {
	dirs?: string[];
	unwritable?: string[];
	files?: Record<string, string>;
	home?: string | null;
}) {
	const dirs = new Set(input.dirs ?? []);
	const unwritable = new Set(input.unwritable ?? []);
	const files = new Map(Object.entries(input.files ?? {}));
	const writes: [string, string][] = [];
	const probe: PlacementProbe = {
		join,
		basename: (p) => p.split("/").filter(Boolean).pop() ?? "",
		dirname: (p) => p.split("/").slice(0, -1).join("/") || "/",
		isDir: (p) => dirs.has(p),
		isWritable: (p) => !unwritable.has(p),
		readFile: (p) => files.get(p) ?? null,
		writeFile: (p, body) => {
			writes.push([p, body]);
			files.set(p, body);
		},
		writeFileExclusive: (p, body) => {
			if (files.has(p)) throw new Error("exists");
			writes.push([p, body]);
			files.set(p, body);
		},
		mkdirp: (p) => {
			dirs.add(p);
			// A real mkdir -p creates every ancestor too; the claim path depends on it.
			const parts = p.split("/").filter(Boolean);
			for (let i = 1; i <= parts.length; i += 1) dirs.add("/" + parts.slice(0, i).join("/"));
		},
		listDir: (p) => {
			const prefix = p.endsWith("/") ? p : `${p}/`;
			return [...dirs]
				.filter((d) => d.startsWith(prefix) && !d.slice(prefix.length).includes("/"))
				.map((d) => d.slice(prefix.length));
		},
		home: input.home === undefined ? "/home/u" : input.home,
	};
	return { probe, dirs, files, writes };
}

/** Unwrap a successful placement, failing loudly on a refusal. Keeps the
 * assertions readable now that the ladder returns a result instead of throwing. */
function placed(input: Parameters<typeof resolveWorktreePlacement>[0]) {
	const r = resolveWorktreePlacement(input);
	if (!r.ok) throw new Error(`expected a placement, got refusal: ${r.reason}`);
	return r.placement;
}

describe("resolveWorktreePlacement — ladder precedence", () => {
	test("step 1: an explicit override beats an existing dir and the default", () => {
		const { probe } = probeWith({ dirs: ["/repo/.worktrees"], home: "/home/u" });
		const r = placed({ root: "/repo", explicitDir: "/elsewhere/trees", probe });
		expect(r.dir).toBe("/elsewhere/trees");
		expect(r.step).toBe("explicit");
	});

	test("step 1: a relative override resolves against the repo root", () => {
		const { probe } = probeWith({ home: "/home/u" });
		const r = placed({ root: "/repo", explicitDir: "trees", probe });
		expect(r.dir).toBe("/repo/trees");
		expect(r.step).toBe("explicit");
	});

	test("step 1: an empty or blank override is ignored, not treated as a path", () => {
		const { probe } = probeWith({ home: "/home/u" });
		for (const explicitDir of ["", "   ", null, undefined]) {
			const r = placed({ root: "/repo", explicitDir, probe });
			expect(r.step).toBe("in-repo-default");
			expect(r.dir).toBe("/repo/.worktrees");
		}
	});

	test("step 2: an existing .worktrees dir wins over the default", () => {
		const { probe } = probeWith({ dirs: ["/repo/.worktrees"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.worktrees");
		expect(r.step).toBe("existing");
	});

	test("step 2: a legacy .pi/worktrees dir is reused, not abandoned", () => {
		const { probe } = probeWith({ dirs: ["/repo/.pi/worktrees"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.pi/worktrees");
		expect(r.step).toBe("existing");
	});

	test("step 2: a foreign convention is reused too", () => {
		const { probe } = probeWith({ dirs: ["/repo/.claude/worktrees"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.claude/worktrees");
		expect(r.step).toBe("existing");
	});

	test("step 2: preference order when several exist — .worktrees wins", () => {
		const { probe } = probeWith({ dirs: ["/repo/.worktrees", "/repo/.pi/worktrees", "/repo/.claude/worktrees"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.worktrees");
		expect(EXISTING_WORKTREE_DIRS[0]).toBe(IN_REPO_DEFAULT);
	});

	test("step 3: clean repo gets the in-repo default", () => {
		const { probe } = probeWith({});
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.worktrees");
		expect(r.step).toBe("in-repo-default");
	});

	test("step 3 beats step 4: an existing dir is used even when the root is unwritable", () => {
		const { probe } = probeWith({ dirs: ["/repo/.worktrees"], unwritable: ["/repo"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.worktrees");
		expect(r.step).toBe("existing");
	});

	test("step 4: unwritable root with no existing dir falls back under home", () => {
		const { probe } = probeWith({ unwritable: ["/repo"], home: "/home/u" });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/home/u/.pi/agent/worktrees/repo");
		expect(r.step).toBe("global-fallback");
	});

	test("step 4: the fallback records its claim so the first root keeps the plain name", () => {
		const { probe, writes } = probeWith({ unwritable: ["/repo", "/other/repo"], home: "/home/u" });
		const first = placed({ root: "/repo", probe });
		expect(first.dir).toBe("/home/u/.pi/agent/worktrees/repo");
		expect(writes).toEqual([[`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`, "/repo"]]);
	});

	test("step 4: the first claimant creates the dir before writing its marker", () => {
		// Found live: without mkdirp the marker write throws ENOENT, the catch
		// treats it as a lost claim, and the FIRST repo is wrongly suffixed
		// (repo3--wt34-fb2 instead of repo3).
		const { probe, dirs } = probeWith({ unwritable: ["/repo"], home: "/home/u" });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/home/u/.pi/agent/worktrees/repo");
		expect(dirs.has("/home/u/.pi/agent/worktrees/repo")).toBe(true);
	});

	test("step 4: a second repo with the same basename gets a distinguishing suffix", () => {
		const { probe } = probeWith({
			unwritable: ["/repo", "/other/repo"],
			home: "/home/u",
			files: { [`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`]: "/repo" },
		});
		const r = placed({ root: "/other/repo", probe });
		expect(r.dir.startsWith("/home/u/.pi/agent/worktrees/repo--other-")).toBe(true);
		expect(r.step).toBe("global-fallback");
	});

	test("step 4: two roots sharing basename AND parent still get distinct dirs", () => {
		// Regression (ocr): the suffix used only the parent basename, so
		// /one/team/repo and /two/team/repo both became `repo--team` and two
		// unrelated repos shared one worktree dir.
		const files = { [`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`]: "/one/team/repo" };
		const { probe } = probeWith({
			unwritable: ["/one/team/repo", "/two/team/repo"],
			home: "/home/u",
			files,
		});
		const a = resolveWorktreePlacement({ root: "/one/team/repo", probe });
		const b = resolveWorktreePlacement({ root: "/two/team/repo", probe });
		expect(a.ok && b.ok).toBe(true);
		if (a.ok && b.ok) expect(a.placement.dir).not.toBe(b.placement.dir);
	});

	test("step 4: a volatile home refuses rather than returning a /tmp tree", () => {
		// Regression (ocr): with HOME under /tmp the fallback path was itself
		// volatile, so the ladder returned a durable-looking tree on volatile storage.
		const { probe } = probeWith({ unwritable: ["/repo"], home: "/tmp/home" });
		const r = resolveWorktreePlacement({ root: "/repo", probe });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/volatile/);
	});

	test("step 4: the same root re-resolves to the same plain dir (idempotent)", () => {
		const { probe } = probeWith({
			unwritable: ["/repo"],
			home: "/home/u",
			files: { [`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`]: "/repo" },
		});
		expect(placed({ root: "/repo", probe }).dir).toBe("/home/u/.pi/agent/worktrees/repo");
	});

	test("step 4: no home and an unwritable root is an error, not a guess", () => {
		const { probe } = probeWith({ unwritable: ["/repo"], home: null });
		const r = resolveWorktreePlacement({ root: "/repo", probe });
		// Assert the WHY, not just that something refused: any refusal would satisfy
		// `{ ok: false }`, which would stop guarding this case at all.
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/no home directory/);
	});
});

describe("resolveWorktreePlacement — ~ in an explicit override", () => {
	test("~/trees expands to the home dir, not a literal ~ inside the repo", () => {
		// Regression (gate round 5): git config values commonly use ~, and this
		// produced `<root>/~/trees` — a directory named "~".
		const { probe } = probeWith({ home: "/home/u" });
		const r = placed({ root: "/repo", explicitDir: "~/trees", probe });
		expect(r.dir).toBe("/home/u/trees");
		expect(r.step).toBe("explicit");
	});

	test("a bare ~ expands to the home dir itself", () => {
		const { probe } = probeWith({ home: "/home/u" });
		expect(placed({ root: "/repo", explicitDir: "~", probe }).dir).toBe("/home/u");
	});

	test("a path that merely contains ~ is left alone", () => {
		const { probe } = probeWith({ home: "/home/u" });
		expect(placed({ root: "/repo", explicitDir: "a~/b", probe }).dir).toBe("/repo/a~/b");
	});
});

describe("resolveWorktreePlacement — ~ with no known home", () => {
	test("refuses rather than creating a literal ~ directory in the repo", () => {
		// Regression (gate round 6): the previous fallback returned the raw value, which
		// produced `<root>/~` — the exact bug `expandHome` exists to prevent.
		const { probe } = probeWith({ home: null });
		const r = resolveWorktreePlacement({ root: "/repo", explicitDir: "~/trees", probe });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/no home directory is known/);
	});
});

describe("resolveWorktreePlacement — volatile storage is never durable", () => {
	test("an explicit override into /tmp is refused", () => {
		const { probe } = probeWith({});
		for (const dir of ["/tmp/trees", "/var/tmp/t", "/dev/shm/t", "/tmp"]) {
			expect(() => placed({ root: "/repo", explicitDir: dir, probe })).toThrow(/volatile/);
		}
	});

	test("the volatile check matches whole segments, not prefixes", () => {
		// /tmpfoo is NOT /tmp — a naive startsWith would wrongly refuse it.
		expect(isVolatilePath("/tmpfoo/trees")).toBe(false);
		expect(isVolatilePath("/tmp/trees")).toBe(true);
		expect(isVolatilePath("/var/tmp/x")).toBe(true);
		expect(isVolatilePath("/my/tmp/x")).toBe(false);
	});

	test("the macOS spellings behind the /tmp and /var symlinks are volatile", () => {
		// Path comparison does not resolve symlinks, so both spellings have to
		// be named: /tmp and /private/tmp are the same place on macOS.
		expect(isVolatilePath("/private/tmp/trees")).toBe(true);
		expect(isVolatilePath("/private/var/tmp/trees")).toBe(true);
		expect(isVolatilePath("/var/folders/xy/trees")).toBe(true);
		expect(isVolatilePath("/private/var/folders/xy/trees")).toBe(true);
	});

	test("a custom TMPDIR is volatile, whatever it points at", () => {
		// The whole point of a durable tree is that it survives a reboot, so a
		// tree under the OS temp dir is not durable wherever TMPDIR points.
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = "/mnt/custom-tmp";
		try {
			expect(isVolatilePath("/mnt/custom-tmp/trees")).toBe(true);
			expect(isVolatilePath("/mnt/custom-tmp")).toBe(true);
			expect(isVolatilePath("/mnt/other/trees")).toBe(false);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
		}
	});

	test("a TMPDIR of / does not make every path volatile", () => {
		// The degenerate root: treating "/" as volatile would refuse every
		// absolute path, including perfectly durable ones.
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = "/";
		try {
			expect(isVolatilePath("/home/u/trees")).toBe(false);
			expect(isVolatilePath("/tmp/trees")).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
		}
	});

	test("a backslash is a filename character on POSIX, not a separator", () => {
		// /tmp\archive is one directory named "tmp\archive" under the root
		// filesystem, not a tree inside /tmp. Converting the separator
		// unconditionally on POSIX would refuse a durable path.
		if (process.platform === "win32") return;
		expect(isVolatilePath("/tmp\\archive")).toBe(false);
		expect(isVolatilePath("/home/u\\trees")).toBe(false);
	});

	test("the ladder never returns a volatile path for any step", () => {
		const cases = [
			probeWith({ dirs: ["/repo/.worktrees"] }),
			probeWith({}),
			probeWith({ unwritable: ["/repo"], home: "/home/u" }),
		];
		for (const { probe } of cases) {
			expect(isVolatilePath(placed({ root: "/repo", probe }).dir)).toBe(false);
		}
	});
});

describe("resolveWorktreePlacement — repo on volatile storage", () => {
	test("a repo rooted in /tmp is refused at ANY step, not just the explicit one", () => {
		// Regression: the volatile check used to guard only the explicit override, so a
		// repo living in /tmp got a durable-looking tree via steps 2-3.
		for (const root of ["/tmp/repo", "/var/tmp/repo", "/dev/shm/repo"]) {
			for (const probe of [
				probeWith({}).probe,
				probeWith({ dirs: [`${root}/.worktrees`] }).probe,
			]) {
				const r = resolveWorktreePlacement({ root, probe });
				// The refusal must be the volatile one. `{ ok: false }` alone would also
				// pass if the ladder refused for an unrelated reason.
				expect(r.ok).toBe(false);
				if (!r.ok) expect(r.reason).toMatch(/volatile/);
			}
		}
	});
});

describe("resolveWorktreePlacement — a durable override rescues a volatile repo", () => {
	test("an absolute override on durable storage is honoured for a repo in /tmp", () => {
		// Regression (gate round 5): the volatile-root guard ran before step 1, so a
		// checkout under /tmp that pinned its trees to a real disk was refused and the
		// only escape hatch was closed.
		const { probe } = probeWith({ home: "/home/u" });
		const r = placed({ root: "/tmp/repo", explicitDir: "/mnt/durable/trees", probe });
		expect(r.dir).toBe("/mnt/durable/trees");
		expect(r.step).toBe("explicit");
	});

	test("a ~ override is expanded before being judged", () => {
		// The refusal half below only proves the guard fired, not that `~` was
		// expanded — a /tmp home refuses either way. The durable half is the pin: an
		// unexpanded `~/trees` would be a literal `~` dir inside the volatile repo.
		const { probe } = probeWith({ home: "/tmp/home" });
		const r = resolveWorktreePlacement({ root: "/tmp/repo", explicitDir: "~/trees", probe });
		expect(r.ok).toBe(false);
		// Deliberately specific: `/volatile/` alone also matches step 1's message, so
		// it could not tell which refusal fired.
		if (!r.ok) expect(r.reason).toMatch(/repo root .* is in volatile storage/);
		const durable = placed({ root: "/tmp/repo", explicitDir: "~/trees", probe: probeWith({ home: "/home/u" }).probe });
		expect(durable.dir).toBe("/home/u/trees");
		expect(durable.step).toBe("explicit");
	});

	test("a relative override that climbs out of the volatile root is resolved first", () => {
		// The relative branch of `isDurableExplicitOverride` is reachable after all: a
		// plain relative name lands under the /tmp root and is refused, but a traversal
		// one resolves to durable storage. Judging the raw string would call every
		// relative override volatile and refuse this legitimate pin.
		const { probe } = probeWith({ home: "/home/u" });
		const plain = resolveWorktreePlacement({ root: "/tmp/repo", explicitDir: "trees", probe });
		expect(plain.ok).toBe(false);
		if (!plain.ok) expect(plain.reason).toMatch(/repo root .* is in volatile storage/);
		const climb = placed({ root: "/tmp/repo", explicitDir: "../../mnt/durable", probe });
		expect(climb.dir).toBe("/mnt/durable");
		expect(climb.step).toBe("explicit");
	});
});

describe("resolveWorktreePlacement — any-name discovery", () => {
	test("a worktrees container this file has never heard of is reused", () => {
		const { probe } = probeWith({ dirs: ["/repo/trees/worktrees", "/repo/custom-worktrees"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/custom-worktrees");
		expect(r.step).toBe("existing");
	});

	test("a plain unrelated dir is NOT adopted", () => {
		const { probe } = probeWith({ dirs: ["/repo/src", "/repo/docs"] });
		const r = placed({ root: "/repo", probe });
		expect(r.dir).toBe("/repo/.worktrees");
		expect(r.step).toBe("in-repo-default");
	});

	test("known names still win over a discovered one", () => {
		const { probe } = probeWith({ dirs: ["/repo/.worktrees", "/repo/other-worktrees"] });
		expect(placed({ root: "/repo", probe }).dir).toBe("/repo/.worktrees");
	});
});

describe("defaultWorktreePaths — a refusal is surfaced, not swallowed", () => {
	test("a volatile repo returns ok:false instead of silently picking .worktrees", () => {
		// Regression: an earlier version caught the refusal and degraded to the
		// in-repo default, which put a durable tree in /tmp through the claim path.
		const r = defaultWorktreePaths({ join }, "/tmp/repo");
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toMatch(/volatile/);
	});

	test("a normal repo returns paths built from the decided dir", () => {
		const r = defaultWorktreePaths({ join: (a, b) => `${a}/${b}` }, "/srv/app");
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.paths.worktreePathFor("/srv/app", "user/feat")).toContain("user+feat");
		}
	});
});

describe("fallback claim is atomic, and the plan path never claims", () => {
	/** A probe that always reports "free" — the STALE READ both racers see when they
	 * interleave before either marker is visible. A sequential read-after-write would
	 * never exercise the property, which is what made the first version of this test
	 * vacuous. */
	const staleProbe = (shared: Map<string, string>, counters: { writes: number; mkdirs: number }) => ({
		join: (...parts: string[]) => parts.join("/"),
		basename: (p: string) => p.split("/").filter(Boolean).pop() ?? "",
		dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
		isDir: () => false,
		isWritable: () => false, // force the global fallback
		readFile: () => null,
		writeFile: (p: string, v: string) => {
			counters.writes += 1;
			shared.set(p, v);
		},
		writeFileExclusive: (p: string, v: string) => {
			counters.writes += 1;
			if (shared.has(p)) throw new Error("EEXIST");
			shared.set(p, v);
		},
		mkdirp: () => { counters.mkdirs += 1; },
		listDir: () => [],
		home: "/home/u",
	});

	test("two roots racing on one base do not both win it", () => {
		// Regression (gate round 4): `claim` was mkdirp + unconditional writeFile, so
		// two racers with a stale read both believed they owned the same base and
		// returned the same directory. Exclusive create lets the filesystem decide.
		const shared = new Map<string, string>();
		const counters = { writes: 0, mkdirs: 0 };
		const a = resolveWorktreePlacement({ root: "/one/team/repo", probe: staleProbe(shared, counters) });
		const b = resolveWorktreePlacement({ root: "/two/team/repo", probe: staleProbe(shared, counters) });
		expect(a.ok && b.ok).toBe(true);
		if (!a.ok || !b.ok) return;
		expect(a.placement.dir).not.toBe(b.placement.dir);
	});

	test("preview claims nothing on the base path when the base is free", () => {
		// The companion test below starts with the base already held, so it only ever
		// exercises the candidate guard. This one starts free, and is therefore the
		// only test that fails if the base-path guard is dropped.
		const counters = { writes: 0, mkdirs: 0 };
		const probe = {
			join: (...parts: string[]) => parts.join("/"),
			basename: (p: string) => p.split("/").filter(Boolean).pop() ?? "",
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
			isDir: () => false,
			isWritable: () => false,
			readFile: () => null,
			writeFile: () => { counters.writes += 1; },
			writeFileExclusive: () => { counters.writes += 1; },
			mkdirp: () => { counters.mkdirs += 1; },
			listDir: () => [],
			home: "/home/u",
		};
		const r = resolveWorktreePlacement({ root: "/repo", probe, preview: true });
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.placement.dir).not.toContain("--");
		expect(counters).toEqual({ writes: 0, mkdirs: 0 });
	});

	test("preview claims nothing, on the base path and on the candidate path", () => {
		// Regression (gate round 4): planDispatch runs the ladder before any claim, and
		// on the fallback branch claiming creates a dir + marker inside the operator's
		// home. A plan must answer the question without touching the filesystem.
		//
		// Both paths are exercised: with the base already held by another root, the
		// scan moves to a candidate, so mutating either guard alone must fail this.
		const shared = new Map<string, string>();
		const counters = { writes: 0, mkdirs: 0 };
		const held = staleProbe(shared, counters);
		const taken = { ...held, readFile: (p: string) => (p.endsWith(".owner:root") && !p.includes("--") ? "/someone/else" : null) };
		const r = resolveWorktreePlacement({ root: "/repo", probe: taken, preview: true });
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.placement.step).toBe("global-fallback");
			expect(r.placement.dir).toContain("--");
		}
		expect(counters).toEqual({ writes: 0, mkdirs: 0 });
	});
});

describe("OWNERSHIP_MARKER — unreachable as a worktree dir name", () => {
	test("the marker name is not a legal slug, and no flatten can produce it", () => {
		// Regression (gate round 6): `.root` was legal, and `.root+owner` was reachable
		// as the flatten of slug `.root/owner` — so a tree could collide with the
		// marker file. The marker must contain a character the slug charset rejects
		// AND the flattener cannot emit.
		expect(validateWorktreeSlug(OWNERSHIP_MARKER)).toBeDefined();
		expect(OWNERSHIP_MARKER).toContain(":");
		// The flattener only maps "/" -> "+", so it can never emit ":".
		expect(flattenWorktreeSlug(".owner/root")).not.toBe(OWNERSHIP_MARKER);
		expect(flattenWorktreeSlug(`.owner/${OWNERSHIP_MARKER}`)).not.toBe(OWNERSHIP_MARKER);
	});
});

describe("isWorktreesLikeDir — the discovery predicate", () => {
	test("accepts real container names, including two-segment ones", () => {
		for (const name of [".worktrees", ".pi/worktrees", "worktrees", "custom-worktrees", "my_worktrees", "Worktrees"]) {
			expect(isWorktreesLikeDir(name)).toBe(true);
		}
	});
	test("rejects a bare endsWith false positive", () => {
		// `notworktrees` ends in "worktrees" but is not a container; adopting it would
		// also make repoRootFor drop a real path segment.
		for (const name of ["notworktrees", "src", "docs", "worktrees-old", "worktrees.bak"]) {
			expect(isWorktreesLikeDir(name)).toBe(false);
		}
	});
});

describe("disambiguate — ownership is claimed, not inferred from the name", () => {
	test("a third same-basename repo gets its own dir, not the second's", () => {
		// The suffix includes a digest, but separation must not DEPEND on the digest:
		// each candidate is verified by its ownership marker, so any number of repos land
		// in distinct dirs.
		const files = { [`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`]: "/a/team/repo" };
		const { probe } = probeWith({
			unwritable: ["/a/team/repo", "/b/team/repo", "/c/team/repo"],
			home: "/home/u",
			files,
		});
		const dirs = ["/a/team/repo", "/b/team/repo", "/c/team/repo"].map((root) => {
			const r = resolveWorktreePlacement({ root, probe });
			return r.ok ? r.placement.dir : `REFUSED:${r.reason}`;
		});
		expect(new Set(dirs).size).toBe(3);
	});

	test("an already-claimed dir is never reused by a different root", () => {
		// Pre-claim every name a second root might try; it must refuse rather than
		// return a directory owned by someone else.
		const root = "/b/team/repo";
		const files: Record<string, string> = { [`/home/u/.pi/agent/worktrees/repo/${OWNERSHIP_MARKER}`]: "/a/team/repo" };
		for (let i = 0; i < 64; i += 1) {
			files[`/home/u/.pi/agent/worktrees/repo--team-${i}/${OWNERSHIP_MARKER}`] = "/someone/else";
		}
		const { probe, files: live } = probeWith({ unwritable: [root], home: "/home/u", files });
		const r = resolveWorktreePlacement({ root, probe });
		// Either a fresh dir or a refusal — never an aliased one. Read the marker from
		// the probe's live map, since claims written during the call land there.
		if (r.ok) expect(live.get(`${r.placement.dir}/${OWNERSHIP_MARKER}`)).toBe(root);
		else expect(r.reason).toMatch(/no free worktree directory/);
	});
});

describe("disambiguate — the attempt cap is intentional and reported", () => {
	test("exhausting the scan is an explicit refusal naming the cap", () => {
		// Make EVERY claim lose and EVERY marker read "taken by another root", so the
		// scan cannot escape by finding a free name. This is the only way to prove the
		// bound is real: seeding specific names does not work, because the suffix the
		// scan generates first depends on the digest and would simply be free.
		const root = "/b/team/repo";
		const base = "/home/u/.pi/agent/worktrees/repo";
		const neverWritable = {
			join: (...parts: string[]) => parts.join("/"),
			basename: (p: string) => p.split("/").filter(Boolean).pop() ?? "",
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
			isDir: () => false,
			// The repo root is writable enough to reach the fallback path only because
			// we report it unwritable; every candidate dir below is "already owned".
			isWritable: (p: string) => p !== root,
			readFile: (p: string) => (p === `${base}/${OWNERSHIP_MARKER}` ? "/a/team/repo" : "/someone/else"),
			writeFile: () => {
				throw new Error("claim denied");
			},
			mkdirp: () => {
				throw new Error("claim denied");
			},
			listDir: () => [],
			home: "/home/u",
		} as unknown as PlacementProbe;
		const r = resolveWorktreePlacement({ root, probe: neverWritable });
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.reason).toMatch(/no free worktree directory/);
			expect(r.reason).toMatch(/64/);
		}
	});
});

describe("resolveWorktreePlacement — repo basename keying", () => {
	test("a basename with awkward characters is sanitized into a real segment", () => {
		const { probe } = probeWith({ unwritable: ["/weird/my repo (1)"], home: "/home/u" });
		const r = placed({ root: "/weird/my repo (1)", probe });
		expect(r.dir).toBe("/home/u/.pi/agent/worktrees/my-repo--1");
	});

	test("a repo whose basename sanitizes to nothing still gets a usable dir", () => {
		const { probe } = probeWith({ unwritable: ["/x/..."], home: "/home/u" });
		const r = placed({ root: "/x/...", probe });
		expect(r.dir.startsWith("/home/u/.pi/agent/worktrees/")).toBe(true);
		expect(r.dir).not.toBe("/home/u/.pi/agent/worktrees/");
	});
});

describe("readExplicitWorktreeDir — ladder step 1 is actually reachable", () => {
	const gitReturning = (result: { code: number; stdout: string; stderr: string }) => {
		const calls: string[][] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			return result;
		};
		return { git, calls };
	};

	test("reads worktree.dir from git config", async () => {
		const { git, calls } = gitReturning({ code: 0, stdout: "/custom/trees\n", stderr: "" });
		expect(await readExplicitWorktreeDir(git, "/repo")).toBe("/custom/trees");
		expect(calls[0]).toEqual(["config", "--get", "worktree.dir"]);
	});

	test("unset config falls through instead of failing the dispatch", async () => {
		// git exits 1 for a missing key; that must mean "no override", not an error.
		const { git } = gitReturning({ code: 1, stdout: "", stderr: "" });
		expect(await readExplicitWorktreeDir(git, "/repo")).toBeNull();
	});

	test("a blank value is not an override", async () => {
		const { git } = gitReturning({ code: 0, stdout: "   \n", stderr: "" });
		expect(await readExplicitWorktreeDir(git, "/repo")).toBeNull();
	});

	test("the override it reads actually wins the ladder", async () => {
		const { git } = gitReturning({ code: 0, stdout: "/custom/trees\n", stderr: "" });
		const explicitDir = await readExplicitWorktreeDir(git, "/repo");
		const { probe } = probeWith({ dirs: ["/repo/.worktrees"] });
		const r = placed({ root: "/repo", explicitDir, probe });
		expect(r.step).toBe("explicit");
		expect(r.dir).toBe("/custom/trees");
	});
});
