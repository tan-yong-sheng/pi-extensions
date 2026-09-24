import { describe, expect, test } from "bun:test";
import { isDangerousCommand } from "./danger-patterns.ts";

describe("background command safety", () => {
	test.each([
		"$(rm --recursive /tmp/work)",
		"foo &&rm -rf /tmp/work",
		"rm -Rf /tmp/work",
		"rm -f -r /tmp/work",
		"git -C repo push origin main",
		"git clean -fd",
		"screen -S build -dm",
		"cat /workspace/.env",
	])("rejects dangerous shell forms: %s", (command) => {
		expect(isDangerousCommand(command)).toBe(true);
	});

	test("still permits a non-recursive file removal", () => {
		expect(isDangerousCommand("rm /tmp/work/file")).toBe(false);
	});
});
