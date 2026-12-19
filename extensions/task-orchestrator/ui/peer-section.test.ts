import { describe, expect, test } from "bun:test";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import { PEERS_MAX_ROWS, PeerRows, peerSectionLines, type PeerRow } from "./peer-section.ts";
import type { PeerState } from "../peer/peer-rows.ts";
import type { PeerMessages } from "./message-section.ts";

/** Identity theme: `fg(color, text)` returns text, `bold(text)` returns text. */
const theme: any = new Proxy({}, { get: (_target, prop) => (prop === "bold" ? (text: string) => text : (_color: string, text?: string) => text ?? "") });

const peer = (overrides: Partial<PeerRow> = {}): PeerRow => ({
	id: "peer-1",
	instanceId: "inst-1",
	name: "worker",
	ref: "a1b2",
	status: "busy",
	startedAt: 1_700_000_000_000,
	cwd: "/tmp/worker",
	...overrides,
});

const peerState = (rows: readonly PeerRow[]): PeerState => ({ rows: [...rows] });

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

	test("marks the focused peer row so the cursor is visible", () => {
		const peers = [peer({ name: "first", ref: "f111" }), peer({ name: "second", ref: "s222" })];
		const lines = peerSectionLines(peers, 10, 100, theme, 1);
		// The identity theme renders ❯ as itself; the un-focused row must not.
		expect(lines[2]).toContain("❯");
		expect(lines[1]).not.toContain("❯");
		expect(peerSectionLines(peers, 10, 100, theme)).toHaveLength(3);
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
	peerRows?: () => Promise<PeerState>;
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
			peerRows: async () => peerState([peer(), peer({ name: "idle-peer", ref: "c3d4", status: "idle" })]),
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
		const out = await renderInspector({ peerRows: async () => peerState([]) });
		expect(out).not.toContain("Peers (");
	});

	test("task rows survive a narrow terminal instead of being pushed out", async () => {
		const out = await renderInspector({
			peerRows: async () => peerState(Array.from({ length: 6 }, (_, i) => peer({ name: `p${i}`, ref: `r${i}` }))),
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

describe("PeerRows cache and pane", () => {
	test("refresh keeps the last rows when the source throws", async () => {
		let fail = false;
		const cache = new PeerRows(async () => {
			if (fail) throw new Error("down");
			return peerState([peer()]);
		});
		await cache.refresh();
		expect(cache.selectable).toHaveLength(1);
		fail = true;
		await cache.refresh();
		expect(cache.selectable).toHaveLength(1);
	});

	test("selectable is capped at PEERS_MAX_ROWS and renderedCount tracks the budget", async () => {
		const cache = new PeerRows(async () => peerState(Array.from({ length: 8 }, (_, i) => peer({ id: `p${i}`, ref: `r${i}` }))));
		await cache.refresh();
		expect(cache.selectable).toHaveLength(PEERS_MAX_ROWS);
		const out: string[] = [];
		expect(cache.appendPeers(out, 5, 100, theme, true)).toBe(true);
		// title + pad + 2 rows + pager => 2 rendered peer rows
		expect(cache.renderedCount).toBe(2);
		expect(cache.paneOpen).toBe(false);
	});

	test("togglePane opens and closes on the same peer; panePeer drives detailLines", async () => {
		const cache = new PeerRows(async () => peerState([peer()]));
		await cache.refresh();
		cache.togglePane("inst-1");
		expect(cache.paneOpen).toBe(true);
		const lines = cache.detailLines({}, 100, theme);
		expect(lines[0]).toContain("Peer worker");
		expect(lines[0]).toContain("[a1b2]");
		expect(lines.join("\n")).toContain("Active tasks");
		cache.togglePane("inst-1");
		expect(cache.paneOpen).toBe(false);
		expect(cache.detailLines({}, 100, theme)).toEqual([]);
	});

	test("followPane moves an open pane but never opens a closed one", async () => {
		const cache = new PeerRows(async () => peerState([peer({ name: "first", ref: "f111", instanceId: "inst-first" }), peer({ name: "second", ref: "s222", instanceId: "inst-second" })]));
		await cache.refresh();
		// Cursor movement alone must not open a pane: Enter is the opener.
		cache.followPane("inst-first");
		expect(cache.paneOpen).toBe(false);
		cache.togglePane("inst-first");
		expect(cache.paneOpen).toBe(true);
		cache.followPane("inst-second");
		expect(cache.paneOpen).toBe(true);
		expect(cache.detailLines({}, 100, theme)[0]).toContain("second");
		// Leaving the peer rows KEEPS the pane: the right pane survives
		// navigation to other sections until Esc or another pane opens.
		cache.followPane(undefined);
		expect(cache.paneOpen).toBe(true);
		expect(cache.detailLines({}, 100, theme)[0]).toContain("second");
	});

	test("the pane survives a change of the peer's display ref", async () => {
		// The display ref is mutable: a colliding peer joining grows it and
		// the peer leaving shrinks it. The pane is keyed by the instance
		// id, so it stays open and keeps showing the same peer.
		let rows = [peer({ instanceId: "inst-1", ref: "a1b2" })];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("inst-1");
		expect(cache.paneOpen).toBe(true);
		// Another peer joins whose name collides: the ref grows.
		rows = [peer({ instanceId: "inst-1", ref: "a1b2c3d4" })];
		await cache.refresh();
		expect(cache.paneOpen).toBe(true);
		expect(cache.detailLines({}, 100, theme)[0]).toContain("[a1b2c3d4]");
	});

	test("a pane whose peer vanishes closes with the peer", async () => {
		let rows = [peer()];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("inst-1");
		expect(cache.paneOpen).toBe(true);
		// The peer leaves on the next poll: the pane must not keep an empty
		// right slot open.
		rows = [];
		await cache.refresh();
		expect(cache.paneOpen).toBe(false);
	});

	test("the pane lists inbound traffic still waiting on admission", async () => {
		const cache = new PeerRows(async () => peerState([peer({ ref: "a1b2c3d4", instanceId: "a1b2c3d4e5f60718293a4b5c6d7e8f90" })]));
		await cache.refresh();
		cache.togglePane("a1b2c3d4e5f60718293a4b5c6d7e8f90");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: {
						count: 1,
						rows: [{ messageId: "q-1", from: { name: "beta", ref: "a1b2c3d4", instanceId: "a1b2c3d4e5f60718293a4b5c6d7e8f90" }, summary: "queued work", text: "queued work", createdAt: 1_700_000_000_000, held: false, busy: false }],
					},
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [],
			},
			100,
			theme,
		);
		expect(lines.join("\n")).toContain("queued work");
	});

	test("the pane does not show a queued message from a peer sharing the ref prefix", async () => {
		// Two peers whose instance ids share their first 8 characters: the
		// wire ref alone cannot tell them apart, so the pane must correlate
		// the queued row by the full instance id.
		const mine = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
		const other = "a1b2c3d4ffff00001111222233334444";
		const cache = new PeerRows(async () => peerState([peer({ ref: "a1b2c3d4", instanceId: mine })]));
		await cache.refresh();
		cache.togglePane(mine);
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: {
						count: 2,
						rows: [
							{ messageId: "q-1", from: { name: "beta", ref: "a1b2c3d4", instanceId: mine }, summary: "my queued work", text: "my queued work", createdAt: 1_700_000_000_000, held: false, busy: false },
							{ messageId: "q-2", from: { name: "gamma", ref: "a1b2c3d4", instanceId: other }, summary: "other queued work", text: "other queued work", createdAt: 1_700_000_000_001, held: false, busy: false },
						],
					},
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).toContain("my queued work");
		expect(text).not.toContain("other queued work");
	});

	test("the pane lists outbound traffic addressed by ref or id", async () => {
		const cache = new PeerRows(async () => peerState([peer({ id: "peer-1", instanceId: "inst-1", name: "worker", ref: "a1b2" })]));
		await cache.refresh();
		cache.togglePane("inst-1");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: { count: 0, rows: [] },
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [
					outboxRow({ id: "by-ref", target: "a1b2", summary: "sent by ref" }),
					outboxRow({ id: "by-instance", target: "inst-1", summary: "sent by instance" }),
					outboxRow({ id: "by-session", target: "peer-1", summary: "sent by session" }),
					outboxRow({ id: "by-name", target: "worker", summary: "sent by name" }),
					outboxRow({ id: "other", target: "someone-else", summary: "sent to another peer" }),
				],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).toContain("sent by ref");
		expect(text).toContain("sent by instance");
		expect(text).toContain("sent by session");
		expect(text).toContain("sent by name");
		expect(text).not.toContain("sent to another peer");
	});

	test("outbound traffic addressed by an older, shorter ref stays in the pane", async () => {
		// The ref grew from `a1b2` to `a1b2c3d4` when a colliding peer
		// joined. The message was sent while the shorter spelling was the
		// label, so the row must still be matched to this peer.
		const rows = [peer({ id: "peer-1", instanceId: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "a1b2c3d4" })];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: { count: 0, rows: [] },
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [
					outboxRow({ id: "stale-label", target: "worker [a1b2c3]", summary: "sent before the ref grew" }),
					outboxRow({ id: "stale-label-other", target: "someone [a1b2c3]", summary: "another peer, same ref" }),
				],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).toContain("sent before the ref grew");
		expect(text).not.toContain("another peer, same ref");
	});

	test("a stamped ref that two same-named peers share is attributed to neither", async () => {
		// The ref grew because a second peer's instance id begins with the
		// same spelling. `worker [a1b2c3]` therefore names both, so the pane
		// must not claim a send that may have gone to the other one.
		const rows = [
			peer({ id: "peer-1", instanceId: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "a1b2c3d4" }),
			peer({ id: "peer-2", instanceId: "a1b2c3ffffe5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "a1b2c3ff" }),
		];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: { count: 0, rows: [] },
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [
					outboxRow({ id: "ambiguous", target: "worker [a1b2c3]", summary: "could be either worker" }),
					// The positive control: the same pane DOES claim a row whose
					// target names this peer unambiguously, so the negative
					// assertion above is not vacuous.
					outboxRow({ id: "unique", target: "worker [a1b2c3d4]", summary: "names this worker alone" }),
				],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).not.toContain("could be either worker");
		expect(text).toContain("names this worker alone");
	});

	test("a bare name two peers share is attributed to neither", async () => {
		// Legacy rows carry no resolved id, so the target text is all the
		// pane has. `worker` names both peers, so neither may claim it.
		const rows = [
			peer({ id: "peer-1", instanceId: "aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "aaaa" }),
			peer({ id: "peer-2", instanceId: "bbbbbbbbc3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "bbbb" }),
		];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "cccccccccccccccccccccccccccccccc", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: { count: 0, rows: [] },
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [
					outboxRow({ id: "bare-name", target: "worker", summary: "sent to worker" }),
					// Positive control: the same pane DOES claim a row whose
					// target names this peer unambiguously.
					outboxRow({ id: "unique", target: "worker [aaaa]", summary: "names this worker alone" }),
				],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).not.toContain("sent to worker");
		expect(text).toContain("names this worker alone");
	});

	test("the resolved instance id decides the pane, not the target spelling", async () => {
		// Two workers share a name, so `worker` is ambiguous as text. The
		// outbox recorded which peer the send resolved to, and that is the
		// identity the pane must use.
		const rows = [
			peer({ id: "peer-1", instanceId: "aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "aaaa" }),
			peer({ id: "peer-2", instanceId: "bbbbbbbbc3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "bbbb" }),
		];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const messages = {
			inbox: {
				self: { name: "alpha", instanceId: "cccccccccccccccccccccccccccccccc", ref: "c3d4", phase: "idle" as const, inbound: "accept" as const, latched: false, shuttingDown: false },
				pending: { count: 0, rows: [] },
				admission: { senders: 0, seen: 0, outboundBudget: 0 },
				recent: [],
				notifies: [],
				history: [],
			},
			outbox: [
				outboxRow({
					id: "resolved",
					target: "worker",
					summary: "went to the first worker",
					state: "confirmed",
					resolvedInstanceId: "aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6",
					resolvedPeerId: "peer-1",
				}),
			],
		};
		expect(cache.detailLines(messages, 100, theme).join("\n")).toContain("went to the first worker");

		// The same row must not appear in the OTHER worker's pane.
		const other = new PeerRows(async () => peerState(rows));
		await other.refresh();
		other.togglePane("bbbbbbbbc3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		expect(other.detailLines(messages, 100, theme).join("\n")).not.toContain("went to the first worker");
	});

	test("a row survives the peer's restart through its session id", async () => {
		// The peer restarted: same session, new instance id. The row records
		// both, and the session id is what still names it. A second worker
		// makes the bare target `worker` ambiguous, so the row can only
		// reach this pane through the recorded session id.
		const restarted = peer({
			id: "peer-1",
			instanceId: "99999999c3d4e5f6a7b8c9d0a1b2c3d4e5f6",
			name: "worker",
			ref: "9999",
		});
		const other = peer({ id: "peer-2", instanceId: "88888888c3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "8888" });
		const rows = [restarted, other];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("99999999c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const messages = {
			inbox: {
				self: { name: "alpha", instanceId: "cccccccccccccccccccccccccccccccc", ref: "c3d4", phase: "idle" as const, inbound: "accept" as const, latched: false, shuttingDown: false },
				pending: { count: 0, rows: [] },
				admission: { senders: 0, seen: 0, outboundBudget: 0 },
				recent: [],
				notifies: [],
				history: [],
			},
			outbox: [
				outboxRow({
					id: "before-restart",
					target: "worker",
					summary: "sent before the restart",
					state: "confirmed",
					resolvedInstanceId: "aaaaaaaac3d4e5f6a7b8c9d0a1b2c3d4e5f6",
					resolvedPeerId: "peer-1",
				}),
			],
		};
		expect(cache.detailLines(messages, 100, theme).join("\n")).toContain("sent before the restart");
		// ...and not in the other worker's pane.
		const otherCache = new PeerRows(async () => peerState(rows));
		await otherCache.refresh();
		otherCache.togglePane("88888888c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		expect(otherCache.detailLines(messages, 100, theme).join("\n")).not.toContain("sent before the restart");
	});

	test("a row whose recorded peer is gone is not claimed by a same-named replacement", async () => {
		// The original worker ended and a new session took its name. The row
		// records who it actually reached, and that record is authoritative:
		// the replacement must not inherit the send.
		const replacement = peer({ id: "peer-9", instanceId: "77777777c3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "7777" });
		const rows = [replacement];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("77777777c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const messages = {
			inbox: {
				self: { name: "alpha", instanceId: "cccccccccccccccccccccccccccccccc", ref: "c3d4", phase: "idle" as const, inbound: "accept" as const, latched: false, shuttingDown: false },
				pending: { count: 0, rows: [] },
				admission: { senders: 0, seen: 0, outboundBudget: 0 },
				recent: [],
				notifies: [],
				history: [],
			},
			outbox: [
				outboxRow({
					id: "gone-recipient",
					target: "worker",
					summary: "went to the worker that has gone",
					state: "confirmed",
					resolvedInstanceId: "66666666c3d4e5f6a7b8c9d0a1b2c3d4e5f6",
					resolvedPeerId: "peer-1",
				}),
				// Positive control: a row with no recorded identity still
				// matches the replacement by its unique label.
				outboxRow({ id: "legacy", target: "worker [7777]", summary: "legacy row for the replacement" }),
			],
		};
		const text = cache.detailLines(messages, 100, theme).join("\n");
		expect(text).not.toContain("went to the worker that has gone");
		expect(text).toContain("legacy row for the replacement");
	});

	test("a stamped ref shorter than the resolver accepts is not a peer target", async () => {
		// The resolver requires 6-32 hex in `name [ref]`; a 4-5 character
		// bracket is not that form, so it must not be read as one.
		const rows = [peer({ id: "peer-1", instanceId: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6", name: "worker", ref: "a1b2c3d4" })];
		const cache = new PeerRows(async () => peerState(rows));
		await cache.refresh();
		cache.togglePane("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
		const lines = cache.detailLines(
			{
				inbox: {
					self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
					pending: { count: 0, rows: [] },
					admission: { senders: 0, seen: 0, outboundBudget: 0 },
					recent: [],
					notifies: [],
					history: [],
				},
				outbox: [
					outboxRow({ id: "short-ref", target: "worker [a1b2]", summary: "four hex is not a ref" }),
					outboxRow({ id: "five-ref", target: "worker [a1b2c]", summary: "five hex is not a ref" }),
					// Positive control.
					outboxRow({ id: "valid-ref", target: "worker [a1b2c3d4]", summary: "eight hex is a ref" }),
				],
			},
			100,
			theme,
		);
		const text = lines.join("\n");
		expect(text).not.toContain("four hex is not a ref");
		expect(text).not.toContain("five hex is not a ref");
		expect(text).toContain("eight hex is a ref");
	});

	test("a peer that vanishes closes its pane on the next render", async () => {
		const cache = new PeerRows(async () => peerState([peer()]));
		await cache.refresh();
		cache.togglePane("inst-1");
		const out: string[] = [];
		cache.appendPeers(out, 4, 100, theme);
		expect(cache.paneOpen).toBe(true);
		// Simulate the peer leaving: refresh with empty rows, then render.
		const empty = new PeerRows(async () => peerState([]));
		await empty.refresh();
		empty.appendPeers(out, 4, 100, theme);
		expect(empty.paneOpen).toBe(false);
	});
});

describe("TaskInspector peer selection", () => {
	test("w/s reaches peer rows and Enter opens the detail pane", async () => {
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{ peerRows: async () => peerState([peer(), peer({ name: "second", ref: "zz99", status: "idle", id: "p2", instanceId: "i2" })]) },
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		// The cursor space comes from the last render, so paint one frame first.
		inspector.render(100);
		// one task + two peers: cursor starts on the task; one step lands on peer 1.
		inspector.moveSelection(1);
		expect(inspector.peerIndex).toBe(0);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		const rendered = (inspector.render(100) as string[]).join("\n");
		expect(rendered).toContain("Peer worker");
		// Escape closes the pane before anything else.
		inspector.handleInput("\x1b");
		expect(inspector.peerRows.paneOpen).toBe(false);
	});

	test("an open peer pane follows the cursor and survives leaving the peer rows", async () => {
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{ peerRows: async () => peerState([peer(), peer({ name: "second", ref: "zz99", status: "idle", id: "p2", instanceId: "i2" })]) },
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		inspector.render(100);
		inspector.moveSelection(1);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		// Moving to the next peer moves the pane with it.
		inspector.moveSelection(1);
		expect(inspector.peerIndex).toBe(1);
		expect(inspector.peerRows.paneOpen).toBe(true);
		expect((inspector.render(100) as string[]).join("\n")).toContain("Peer second");
		// Leaving the peer rows KEEPS the pane on the last peer (Option A):
		// the right pane survives navigation to other sections. The pane last
		// followed the cursor onto peer 0, so it stays on that peer.
		inspector.moveSelection(-1);
		expect(inspector.peerIndex).toBe(0);
		inspector.moveSelection(-1);
		expect(inspector.peerIndex).toBe(-1);
		expect(inspector.peerRows.paneOpen).toBe(true);
		expect((inspector.render(100) as string[]).join("\n")).toContain("Peer worker");
		// Escape still closes it.
		inspector.handleInput("\x1b");
		expect(inspector.peerRows.paneOpen).toBe(false);
	});

	test("jumping to a group clears the peer selection but keeps the pane", async () => {
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{ peerRows: async () => peerState([peer()]) },
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		inspector.render(100);
		inspector.moveSelection(1);
		expect(inspector.peerIndex).toBe(0);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		inspector.jumpToGroup(1);
		expect(inspector.peerIndex).toBe(-1);
		// A group jump is navigation, not a request for another pane: the peer
		// pane stays open on its peer (Option A).
		expect(inspector.peerRows.paneOpen).toBe(true);
	});

	test("Enter on a task row gives the right slot to task details", async () => {
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{ peerRows: async () => peerState([peer()]) },
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		inspector.render(100);
		// Open the peer pane, then go back to the task row.
		inspector.moveSelection(1);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		inspector.moveSelection(-1);
		expect(inspector.cursorOnTaskRow()).toBe(true);
		// Enter asks for task details: the peer pane gives up the right slot
		// so the pane shows what was asked for.
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(false);
		expect(inspector.expanded).toBe(true);
	});

	test("collapsing the Messages pane does not wipe an open peer pane", async () => {
		// Regression: the Messages Enter handler used to closePane() before
		// toggling `expanded`, so collapsing (expanded true -> false) destroyed
		// the peer pane and cleared paneRef, leaving the right slot empty with
		// no way for followPane to restore it.
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{
				peerRows: async () => peerState([peer()]),
				peerMessages: () => ({
					history: [],
					pending: { count: 0, oldestAt: undefined, rows: [] },
					outbox: [],
				}),
			},
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		inspector.render(100);
		// Open the peer pane on the peer row.
		inspector.moveSelection(1);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		// Collapse path: expanded true -> false must not touch the peer pane.
		// Drive it directly since the Messages row needs traffic to focus.
		inspector.expanded = true;
		inspector.messages.focused = true;
		inspector.handleInput("\r");
		expect(inspector.expanded).toBe(false);
		expect(inspector.peerRows.paneOpen).toBe(true);
	});

	test("an open peer pane captures Up/Down as pane scroll, not cursor movement", async () => {
		// Consistency with Subagents/Shell commands: once Enter opens the peer
		// pane, Up/Down scroll the pane instead of moving to the next/previous
		// peer row. Esc or Enter leaves it, then Up/Down moves the cursor again.
		const inspector: any = new TaskInspector(
			theme,
			() => {},
			new FakeTaskBackend([task(1)]),
			() => {},
			undefined,
			() => 40,
			{
				peerRows: async () => peerState([peer(), peer({ name: "second", ref: "zz99", status: "idle", id: "p2", instanceId: "i2" })]),
				peerMessages: () => ({ history: [], pending: { count: 0, oldestAt: undefined, rows: [] }, outbox: [] }),
			},
		);
		clearInterval(inspector.timer);
		inspector.loading = false;
		for (let i = 0; i < 100 && inspector.refreshing; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		inspector.render(100);
		// One task then two peers: cursor starts on the task; one step lands on peer 0.
		inspector.moveSelection(1);
		expect(inspector.peerIndex).toBe(0);
		inspector.handleInput("\r");
		expect(inspector.peerRows.paneOpen).toBe(true);
		const cursorAtOpen = inspector.docCursor;
		// Down scrolls the pane; the cursor and the pane's peer stay put.
		inspector.handleInput("s");
		expect(inspector.detailsScroll).toBeGreaterThan(0);
		expect(inspector.peerIndex).toBe(0);
		expect(inspector.docCursor).toBe(cursorAtOpen);
		// Up scrolls back.
		inspector.handleInput("w");
		expect(inspector.detailsScroll).toBe(0);
		// Esc closes the pane; Up/Down move the cursor again.
		inspector.handleInput("\x1b");
		expect(inspector.peerRows.paneOpen).toBe(false);
		inspector.handleInput("s");
		expect(inspector.peerIndex).toBe(1);
	});
});
