import { describe, expect, test } from "bun:test";
import { PR_THREADS_SCRIPT, prThreadsListCommand } from "./pr-threads.ts";

describe("prThreadsListCommand", () => {
	test("names the installed skill script, never a PATH binary", () => {
		const command = prThreadsListCommand(232);
		expect(command.startsWith(`${PR_THREADS_SCRIPT} list 232`)).toBe(true);
		expect(command).not.toMatch(/\s pr-threads/);
	});

	test("targets the repository the merge named", () => {
		expect(prThreadsListCommand(7, "other/repo")).toBe(
			`${PR_THREADS_SCRIPT} list 7 --repo other/repo`,
		);
	});

	test("quotes a repository slug that would otherwise reach the shell", () => {
		expect(prThreadsListCommand(7, "own;er/repo")).toBe(
			`${PR_THREADS_SCRIPT} list 7 --repo 'own;er/repo'`,
		);
	});
});
