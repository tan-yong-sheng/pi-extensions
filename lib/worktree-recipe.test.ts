import { describe, expect, test } from "bun:test";
import {
	checkoutWorktreeCommand,
	createWorktreeCommand,
	GENERIC_BRANCH_PLACEHOLDER,
	GENERIC_ENCODED_BRANCH_PLACEHOLDER,
	genericWorktreeRecipe,
	localBranchName,
	worktreePath,
} from "./worktree-recipe.ts";

describe("worktree recipe", () => {
	test("the create form is for a branch that does not exist yet", () => {
		expect(createWorktreeCommand("feat")).toBe("mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat");
	});

	test("the checkout form is for a branch that already exists", () => {
		expect(checkoutWorktreeCommand("feat")).toBe("mkdir -p '.worktrees' && git worktree add .worktrees/feat feat");
	});

	test("the checkout form for a remote-tracking ref preserves the name", () => {
		// A slash in the ref name could be a local branch (feature/foo) or a
		// remote-tracking ref (origin/feat). Without knowing the remotes, the
		// recipe preserves the name so it targets the correct branch.
		// The path is percent-encoded and shell-quoted.
		expect(checkoutWorktreeCommand("origin/feat")).toBe(
			"mkdir -p '.worktrees' && git worktree add '.worktrees/origin%2Ffeat' origin/feat",
		);
	});

	test("localBranchName preserves slash-containing names", () => {
		// Without knowing the remotes, we cannot distinguish remote-tracking
		// refs from local branches with slashes.
		expect(localBranchName("origin/feat")).toBe("origin/feat");
		expect(localBranchName("feature/foo")).toBe("feature/foo");
	});

	test("localBranchName leaves a local branch unchanged", () => {
		expect(localBranchName("feat")).toBe("feat");
		expect(localBranchName("main")).toBe("main");
	});

	test("localBranchName leaves a full ref path unchanged", () => {
		// refs/heads/feat is not a remote-tracking ref.
		expect(localBranchName("refs/heads/feat")).toBe("refs/heads/feat");
	});

	test("the two forms are not interchangeable", () => {
		// `git worktree add -b feat` fails with "a branch named 'feat'
		// already exists"; `git worktree add <path> feat` fails with
		// "invalid reference" when feat is new. So a recipe has to pick the
		// form that matches the intent, and naming both is the fallback.
		expect(createWorktreeCommand("feat")).not.toBe(checkoutWorktreeCommand("feat"));
	});

	test("encodes a slash so two branches cannot claim one directory", () => {
		// OCR medium: flattening `/` to `+` maps `feat/x` and `feat+x`
		// onto one directory, so one branch's recipe lands on the other's.
		expect(worktreePath("feat/x")).toBe(".worktrees/feat%2Fx");
		expect(worktreePath("feat+x")).toBe(".worktrees/feat+x");
		// The encoding marker itself is escaped, so the mapping stays
		// injective.
		expect(worktreePath("feat%2Fx")).toBe(".worktrees/feat%252%46x");
	});

	test("encodes the case so a case-insensitive filesystem cannot merge two branches", () => {
		// `feat/A` and `feat/a` are distinct branches, but a macOS or
		// Windows filesystem would map their directories onto one.
		expect(worktreePath("feat/A")).not.toBe(worktreePath("feat/a"));
		expect(worktreePath("feat/A")).toBe(".worktrees/feat%2F%41");
		expect(worktreePath("feat/a")).toBe(".worktrees/feat%2Fa");
	});

	test("encodes every byte, so two unicode names cannot merge", () => {
		// A per-character escape was not injective: a character above
		// U+00FF takes more than two hex digits, so `Ā0` and `က`
		// both encoded to `%1000`. The escape is fixed-width per byte.
		expect(worktreePath("Ā0")).not.toBe(worktreePath("က"));
		expect(worktreePath("Ā0")).toBe(".worktrees/%C4%800");
		expect(worktreePath("က")).toBe(".worktrees/%E1%80%80");
	});

	test("carries the start point so the branch starts where the move said", () => {
		expect(createWorktreeCommand("feat", { from: "main" })).toBe(
			"mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat main",
		);
		expect(createWorktreeCommand("feat", { from: "origin/main" })).toBe(
			"mkdir -p '.worktrees' && git worktree add -b feat .worktrees/feat origin/main",
		);
	});

	test("an orphan branch uses the two-step form", () => {
		// `git worktree add --orphan <path>` names the branch after the
		// path's basename on git 2.43, while a newer git expects the
		// branch name first. Neither single-argument form is portable, so
		// the recipe uses the form that works on both.
		expect(createWorktreeCommand("feat", { orphan: true })).toBe(
			"mkdir -p '.worktrees' && git worktree add --detach .worktrees/feat && " +
			"git -C .worktrees/feat switch --orphan feat",
		);
	});

	test("an orphan name the path cannot reproduce uses the two-step form", () => {
		// The path encodes the slash, so the branch name cannot come from
		// the path's basename; the two-step form names it explicitly.
		expect(createWorktreeCommand("feat/x", { orphan: true })).toBe(
			"mkdir -p '.worktrees' && git worktree add --detach '.worktrees/feat%2Fx' && " +
			"git -C '.worktrees/feat%2Fx' switch --orphan feat/x",
		);
	});

	test("an orphan with a start point uses the two-step form", () => {
		// `git worktree add --orphan` takes no start point, so the
		// worktree is created detached at the start point and the orphan
		// branch is started inside it.
		expect(createWorktreeCommand("feat", { orphan: true, from: "main" })).toBe(
			"mkdir -p '.worktrees' && git worktree add --detach .worktrees/feat main && " +
			"git -C .worktrees/feat switch --orphan feat",
		);
	});

	test("a force-create uses the two-step form", () => {
		// `-b` fails on a branch that already exists, where `-B`/`-C`
		// resets it and succeeds.
		expect(createWorktreeCommand("feat", { forced: true })).toBe(
			"mkdir -p '.worktrees' && git worktree add --detach .worktrees/feat && " +
			"git -C .worktrees/feat switch -C feat",
		);
		expect(createWorktreeCommand("feat", { forced: true, from: "main" })).toBe(
			"mkdir -p '.worktrees' && git worktree add --detach .worktrees/feat main && " +
			"git -C .worktrees/feat switch -C feat",
		);
	});

	test("quotes a name a shell would act on", () => {
		expect(createWorktreeCommand("feat;rm")).toBe(
			"mkdir -p '.worktrees' && git worktree add -b 'feat;rm' '.worktrees/feat%3Brm'",
		);
		expect(createWorktreeCommand("foo'bar")).toBe(
			"mkdir -p '.worktrees' && git worktree add -b 'foo'\\''bar' '.worktrees/foo%27bar'",
		);
	});

	test("the generic recipe names both forms and the case each covers", () => {
		const recipe = genericWorktreeRecipe();
		expect(recipe).toContain(
			`mkdir -p '.worktrees' && git worktree add -b '${GENERIC_BRANCH_PLACEHOLDER}' .worktrees/'${GENERIC_ENCODED_BRANCH_PLACEHOLDER}'`,
		);
		expect(recipe).toContain(
			`mkdir -p '.worktrees' && git worktree add .worktrees/'${GENERIC_ENCODED_BRANCH_PLACEHOLDER}' '${GENERIC_BRANCH_PLACEHOLDER}'`,
		);
		expect(recipe).toContain("branch does not exist yet");
		expect(recipe).toContain("branch already exists");
	});

	test("the generic placeholder is not a branch name git would accept", () => {
		// A space is not allowed in a ref name, so copying the generic
		// command fails with "not a valid branch name" before it creates
		// anything. `<branch>` is a legal ref name: copying that would
		// leave a junk branch and a worktree behind.
		expect(GENERIC_BRANCH_PLACEHOLDER).toContain(" ");
		expect(GENERIC_BRANCH_PLACEHOLDER).not.toBe("<branch>");
		expect(GENERIC_ENCODED_BRANCH_PLACEHOLDER).toContain(" ");
	});

	test("keeps a name off the reserved Windows device names", () => {
		// Windows reserves `con`, `nul` and friends for a file's base name,
		// whatever the extension, so a directory with that name cannot be
		// created there. They are valid branch names.
		expect(worktreePath("con")).toBe(".worktrees/%63on");
		expect(worktreePath("nul")).toBe(".worktrees/%6Eul");
		expect(worktreePath("com1.txt")).toBe(".worktrees/%63om1.txt");
		// The encoding stays injective: the escaped name is not itself a
		// branch name that maps to the same directory.
		expect(worktreePath("%63on")).toBe(".worktrees/%2563on");
		// A name that only holds a reserved word as part of it is fine.
		expect(worktreePath("console")).toBe(".worktrees/console");
	});

	test("keeps a name off the console device names", () => {
		// `CONIN$` and `CONOUT$` are the console devices; Windows reserves
		// them for a file's base name the same way as `con` and `nul`. A `$`
		// is always encoded, so the directory name is never one of them.
		expect(worktreePath("CONIN$")).toBe(".worktrees/%43%4F%4E%49%4E%24");
		expect(worktreePath("conin$")).toBe(".worktrees/conin%24");
		expect(worktreePath("conout$")).toBe(".worktrees/conout%24");
	});

	test("keeps a long name inside the path component limit", () => {
		// Every unsafe byte costs three characters, so a name of
		// multi-byte characters encodes to more than the 255 bytes a path
		// component may hold even though git accepts the name. The
		// directory falls back to a digest, which still separates two
		// names that differ.
		const name = "é".repeat(100);
		const path = worktreePath(name);
		const component = path.slice(".worktrees/".length);
		expect(component.length).toBeLessThanOrEqual(255);
		expect(component).toMatch(/^~h-[0-9a-f]{64}$/);
		expect(worktreePath(`${name}x`)).not.toBe(path);
	});
});
