import { describe, expect, test } from "bun:test";
import {
	checkoutWorktreeCommand,
	createWorktreeCommand,
	genericWorktreeRecipe,
	worktreePath,
} from "./worktree-recipe.ts";

describe("worktree recipe", () => {
	test("the create form is for a branch that does not exist yet", () => {
		expect(createWorktreeCommand("feat")).toBe("git worktree add -b feat .worktrees/feat");
	});

	test("the checkout form is for a branch that already exists", () => {
		expect(checkoutWorktreeCommand("feat")).toBe("git worktree add .worktrees/feat feat");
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
		expect(worktreePath("feat%2Fx")).toBe(".worktrees/feat%252Fx");
	});

	test("carries the start point so the branch starts where the move said", () => {
		expect(createWorktreeCommand("feat", { from: "main" })).toBe(
			"git worktree add -b feat .worktrees/feat main",
		);
		expect(createWorktreeCommand("feat", { from: "origin/main" })).toBe(
			"git worktree add -b feat .worktrees/feat origin/main",
		);
	});

	test("an orphan branch uses the orphan form", () => {
		expect(createWorktreeCommand("feat", { orphan: true })).toBe(
			"git worktree add --orphan .worktrees/feat",
		);
	});

	test("an orphan name the path cannot reproduce uses the two-step form", () => {
		// `git worktree add --orphan <path>` names the branch after the
		// path's basename, so it cannot carry a name with a slash.
		expect(createWorktreeCommand("feat/x", { orphan: true })).toBe(
			"git worktree add --detach '.worktrees/feat%2Fx' && " +
			"git -C '.worktrees/feat%2Fx' switch --orphan feat/x",
		);
	});

	test("an orphan with a start point uses the two-step form", () => {
		// `git worktree add --orphan` takes no start point, so the
		// worktree is created detached at the start point and the orphan
		// branch is started inside it.
		expect(createWorktreeCommand("feat", { orphan: true, from: "main" })).toBe(
			"git worktree add --detach .worktrees/feat main && " +
			"git -C .worktrees/feat switch --orphan feat",
		);
	});

	test("a force-create uses the two-step form", () => {
		// `-b` fails on a branch that already exists, where `-B`/`-C`
		// resets it and succeeds.
		expect(createWorktreeCommand("feat", { forced: true })).toBe(
			"git worktree add --detach .worktrees/feat && " +
			"git -C .worktrees/feat switch -C feat",
		);
		expect(createWorktreeCommand("feat", { forced: true, from: "main" })).toBe(
			"git worktree add --detach .worktrees/feat main && " +
			"git -C .worktrees/feat switch -C feat",
		);
	});

	test("quotes a name a shell would act on", () => {
		expect(createWorktreeCommand("feat;rm")).toBe("git worktree add -b 'feat;rm' '.worktrees/feat;rm'");
		expect(createWorktreeCommand("foo'bar")).toBe("git worktree add -b 'foo'\\''bar' '.worktrees/foo'\\''bar'");
	});

	test("the generic recipe names both forms and the case each covers", () => {
		const recipe = genericWorktreeRecipe();
		expect(recipe).toContain("git worktree add -b <branch> .worktrees/<branch>");
		expect(recipe).toContain("git worktree add .worktrees/<branch> <branch>");
		expect(recipe).toContain("branch does not exist yet");
		expect(recipe).toContain("branch already exists");
	});
});
