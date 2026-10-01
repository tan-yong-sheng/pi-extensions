import { describe, expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { bgTasksTmpDir, listRowLine } from "./task-state.ts";

describe("bgTasksTmpDir", () => {
	test("creates an owner-only directory", () => {
		const dir = bgTasksTmpDir();
		const stat = lstatSync(dir);
		expect(stat.isDirectory()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o700);
		const uid = process.getuid?.();
		if (typeof uid === "number") expect(stat.uid).toBe(uid);
	});
});

describe("listRowLine", () => {
	test("a multi-line command stays one physical row, counted", () => {
		// The confirmed defect: the raw `.slice(0, 100)` passed the embedded
		// newline through, so row 2 rendered at column 0 with no `pueue:` prefix.
		const line = listRowLine({ id: "pueue:21", state: "running", command: "echo A\necho B\necho C" });
		expect(line).not.toContain("\n");
		expect(line).toBe("  pueue:21 [running] :: echo A (+2 lines)");
	});

	test("format contract: age, exit, and state/result stay in place", () => {
		expect(
			listRowLine({ id: "pueue:5", state: "done", result: "success", exitCode: 0, age: "3m", command: "true" }),
		).toBe("  pueue:5 [done/success] age=3m exit=0 :: true");
		expect(listRowLine({ id: "pueue:6", state: "queued", command: "sleep 1" })).toBe("  pueue:6 [queued] :: sleep 1");
	});

	test("long command is cut inside 100 chars with a mark, not mid-word", () => {
		const row = listRowLine({ id: "pueue:1", state: "done", command: "x".repeat(150) }).split(" :: ")[1]!;
		expect(row.length).toBeLessThanOrEqual(100);
		expect(row.endsWith("…")).toBe(true);
	});
});
