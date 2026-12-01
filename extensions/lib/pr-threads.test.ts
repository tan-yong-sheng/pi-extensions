import { describe, expect, test } from "bun:test";
import { prThreadsListCommand, prThreadsResolveCommand } from "./pr-threads.ts";

describe("prThreadsListCommand", () => {
	test("names plain gh, never a skill script", () => {
		const command = prThreadsListCommand(232);
		expect(command.startsWith("gh api graphql")).toBe(true);
		expect(command).not.toContain("/skills/");
		expect(command).not.toContain("pr-threads");
	});

	test("targets the repository the merge named", () => {
		const command = prThreadsListCommand(7, "other/repo");
		expect(command).toContain("owner=other");
		expect(command).toContain("repo=repo");
		expect(command).toContain("number=7");
	});

	test("quotes a repository slug that would otherwise reach the shell", () => {
		const command = prThreadsListCommand(7, "own;er/repo");
		expect(command).toContain("owner='own;er'");
		expect(command).toContain("repo=repo");
	});

	test("falls back to the current checkout when no slug is given", () => {
		const command = prThreadsListCommand(7);
		expect(command).toContain("gh repo view --json owner");
		expect(command).toContain("gh repo view --json name");
	});
});

describe("prThreadsResolveCommand", () => {
	test("is a plain gh graphql mutation with a thread id placeholder", () => {
		const command = prThreadsResolveCommand();
		expect(command.startsWith("gh api graphql")).toBe(true);
		expect(command).toContain("resolveReviewThread");
		expect(command).toContain("<THREAD_ID>");
		expect(command).not.toContain("/skills/");
	});
});
