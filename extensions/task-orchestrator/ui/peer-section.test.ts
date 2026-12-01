import { describe, expect, test } from "bun:test";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import { PEERS_MAX_ROWS, peerSectionLines, type PeerRow } from "./peer-section.ts";
import type { PeerMessages } from "./message-section.ts";

/** Identity theme: `fg(color, text)` returns text, `bold(text)` returns text. */
const theme: any = new Proxy({}, { get: (_target, prop) => (prop === "bold" ? (text: string) => text : (_color: string, text?: string) => text ?? "") });

const peer = (overrides: Partial<PeerRow> = {}): PeerRow => ({
	name: "worker",
	ref: "a1b2",
	status: "busy",
	cwd: "/tmp/worker",
	...overrides,
});

describe("peerSectionLines", () => {
	test("returns nothing for an empty peer list", () => {
		expect(peerSectionLines([], 10, 100, theme)).toEqual([]);
	});

	test("returns nothing when the budget cannot hold title plus a row", () => {
		expect(peerSectionLines([peer()], 1, 100, theme)).toEqual([]);
	});

	test("renders title and one row per peer with status, cwd, and activity", () => {
		const lines = peerSectionLines(
			[peer({ activity: "activity=running:1,paused:1" }), peer({ name: "idle-peer", ref: "c3d4", status: "idle", cwd: "/tmp/idle" })],
			10,
			100,
			theme,
		);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toContain("Peers (2)");
		expect(lines[1]).toContain("worker");
		expect(lines[1]).toContain("[a1b2]");
		expect(lines[1]).toContain("busy");
		expect(lines[1]).toContain("/tmp/worker");
		expect(lines[1]).toContain("activity=running:1,paused:1");
		expect(lines[2]).toContain("idle-peer");
		expect(lines[2]).toContain("idle");
	});

	test("pagers the overflow instead of hiding peers silently", () => {
		const peers = Array.from({ length: 8 }, (_, i) => peer({ name: `p${i}`, ref: `r${i}` }));
		const lines = peerSectionLines(peers, 6, 100, theme);
		// title + 4 rows + pager = 6
		expect(lines).toHaveLength(6);
		expect(lines[0]).toContain("Peers (8)");
		expect(lines.at(-1)).toContain("shown");
		expect(lines.at(-1)).toContain("hidden");
	});

	test("caps the candidate pool at PEERS_MAX_ROWS even with a large budget", () => {
		const peers = Array.from({ length: PEERS_MAX_ROWS + 3 }, (_, i) => peer({ name: `p${i}`, ref: `r${i}` }));
		const lines = peerSectionLines(peers, 20, 100, theme);
		// title + PEERS_MAX_ROWS rows + pager
		expect(lines).toHaveLength(1 + PEERS_MAX_ROWS + 1);
		expect(lines[0]).toContain(`Peers (${peers.length})`);
		expect(lines.at(-1)).toContain("hidden");
	});
});

const task = (id: number) => ({
	id,
	group: "g",
	status: { Running: {} },
	label: "pi-session:s;completion:follow-up",
	command: "echo hi",
	path: "/tmp",
	created_at: new Date().toISOString(),
});

function outboxRow(overrides: Partial<PeerOutboundRow> = {}): PeerOutboundRow {
	return {
		id: "row-1",
		target: "beta",
		message: "please rerun the suite",
		summary: "please rerun the suite",
		state: "pending",
		attempts: 2,
		auto: true,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

async function renderInspector(options: {
	peerRows?: () => Promise<readonly PeerRow[]>;
	peerMessages?: () => PeerMessages;
	height?: number;
	tasks?: ReturnType<typeof task>[];
}): Promise<string> {
	const inspector: any = new TaskInspector(
		theme,
		() => {},
		new FakeTaskBackend(options.tasks ?? [task(1)]),
		() => {},
		undefined,
		() => options.height ?? 40,
		{ peerRows: options.peerRows, peerMessages: options.peerMessages },
	);
	clearInterval(inspector.timer);
	inspector.loading = false;
	// The constructor already fired refresh(); a second call early-returns on
	// `refreshing`, so wait for the in-flight one to land the peerRows cache.
	for (let i = 0; i < 100 && inspector.refreshing; i++) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return (inspector.render(100) as string[]).join("\n");
}

describe("TaskInspector peers section", () => {
	test("renders a Peers section after task groups and before Messages", async () => {
		const out = await renderInspector({
			peerRows: async () => [peer(), peer({ name: "idle-peer", ref: "c3d4", status: "idle" })],
			peerMessages: () => ({ outbox: [outboxRow()] }),
		});
		const peersAt = out.indexOf("Peers (2)");
		const messagesAt = out.indexOf("Messages (");
		expect(peersAt).toBeGreaterThan(-1);
		expect(messagesAt).toBeGreaterThan(peersAt);
		expect(out).toContain("worker");
		expect(out).toContain("idle-peer");
	});

	test("hides the section when there are no live peers", async () => {
		const out = await renderInspector({ peerRows: async () => [] });
		expect(out).not.toContain("Peers (");
	});

	test("task rows survive a narrow terminal instead of being pushed out", async () => {
		const out = await renderInspector({
			peerRows: async () => Array.from({ length: 6 }, (_, i) => peer({ name: `p${i}`, ref: `r${i}` })),
			height: 14,
		});
		expect(out).toContain("echo hi");
	});

	test("peerRows failures degrade to no section, not a failed refresh", async () => {
		const out = await renderInspector({
			peerRows: async () => {
				throw new Error("pueue down");
			},
		});
		expect(out).not.toContain("Peers (");
		expect(out).toContain("echo hi");
	});
});
