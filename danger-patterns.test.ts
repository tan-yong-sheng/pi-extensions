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

describe("m2 quote-concatenation + coverage", () => {
	test.each([
		"r''m -rf /tmp/work",
		'git \'push\' origin main',
		'find /some/dir -delete',
		'shred -u /tmp/work/file',
		'chown root /tmp/work/file',
		'rm "-rf" /tmp/work',
	])("rejects bypass form: %s", (command) => {
		expect(isDangerousCommand(command)).toBe(true);
	});

	test.each([
		"find /some/dir -name '*.log'",
		"rm /tmp/work/file",
	])("still permits benign forms: %s", (command) => {
		expect(isDangerousCommand(command)).toBe(false);
	});
});

describe("ocr escape-normalization", () => {
	test.each(["set's'id sleep 5", 'tm"ux" new-session -d sleep 5', "os.set's'id("])(
		"rejects quote-split orphan escape: %s",
		(command) => {
			expect(isDangerousCommand(command)).toBe(true);
		},
	);
});
