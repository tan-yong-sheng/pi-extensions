import { describe, expect, test } from "bun:test";
import { managedPeerTasks, peerActivityAnnotations } from "./activity.ts";
import type { PueueTask } from "../model/task-state.ts";

function task(id: number, label: string | undefined, status: Record<string, unknown>): PueueTask {
	return { id, label, status } as PueueTask;
}

function groupedTask(id: number, group: string, label: string): PueueTask {
	return { id, group, label, status: { Running: {} } } as PueueTask;
}

const peers = [
	{ id: "peer-a", instanceId: "inst-a" },
	{ id: "peer-b", instanceId: "inst-b" },
	{ id: "peer-c", instanceId: "inst-c" },
	{ id: "peer-d", instanceId: "inst-d" },
];

describe("peerActivityAnnotations", () => {
	test("counts active tasks by session and state, ignoring inactive and unlabeled tasks", () => {
		const tasks = [
			task(1, "pi-session:peer-a;completion:follow-up", { Running: {} }),
			task(2, "pi-session:peer-a;completion:follow-up", { Queued: {} }),
			task(3, "pi-session:peer-a;completion:follow-up", { Done: { result: "success" } }),
			task(4, "pi-session:peer-b;completion:follow-up", { Stashed: {} }),
			task(5, "pi-session:peer-b;completion:follow-up", { Paused: {} }),
			task(6, undefined, { Running: {} }),
			task(7, "pi-session:peer-c;completion:follow-up", { Failed: { result: "failed" } }),
			task(8, "pi-session:peer-d;completion:follow-up", { Done: { result: "success" } }),
		];
		const annotations = peerActivityAnnotations(peers, tasks);
		expect(annotations.get("inst-a")).toBe(" activity=running:1,queued:1");
		expect(annotations.get("inst-b")).toBe(" activity=paused:1,stashed:1");
		// A peer with no active managed tasks gets NO entry — the row stays
		// clean rather than reporting an "activity=none" placeholder.
		expect(annotations.has("inst-c")).toBe(false);
		expect(annotations.has("inst-d")).toBe(false);
	});

	test("returns no entries when no peer has active tasks", () => {
		const tasks = [task(1, "pi-session:peer-a;completion:follow-up", { Done: { result: "success" } })];
		expect(peerActivityAnnotations(peers, tasks).size).toBe(0);
	});

	test("counts subagent tasks under their parent session label", () => {
		const tasks = [
			task(1, "pi-session:peer-a;completion:follow-up;subagent:scout;task:probe", { Running: {} }),
			task(2, "pi-session:peer-a;completion:follow-up", { Running: {} }),
		];
		const annotations = peerActivityAnnotations([{ id: "peer-a", instanceId: "inst-a" }], tasks);
		expect(annotations.get("inst-a")).toBe(" activity=running:2");
	});
});

describe("managedPeerTasks", () => {
	test("keeps only tasks from managed groups", () => {
		const tasks = [
			groupedTask(1, "bg-tasks", "pi-session:peer-a;completion:follow-up"),
			groupedTask(2, "pi-bg-tasks-s-0123456789abcdef", "pi-session:peer-a;completion:follow-up"),
			groupedTask(3, "default", "pi-session:peer-a;completion:follow-up"),
			groupedTask(4, "someone-elses-group", "pi-session:peer-a;completion:follow-up"),
		];
		expect(managedPeerTasks(tasks).map((entry) => entry.id)).toEqual([1, 2]);
	});
});
