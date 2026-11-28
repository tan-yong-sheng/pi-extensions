import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createCollisionGuard, type CollisionGuard } from "./collision.ts";
import type { PeerService } from "./service.ts";

/** Wires the peer collision guard (ADR-0013) into the extension's existing
 * tool hooks. It owns its own listeners so the entry point stays a single
 * install call: the guard needs the peer registry, which only exists once a
 * session has started, so it is created lazily on the first tool call and
 * rebuilt whenever the peer service instance changes. */

export type CollisionHookOptions = {
	/** The live peer service, or null before session_start / after shutdown. */
	getPeerService: () => PeerService | null;
	debug?: (message: string) => void;
};

let guard: CollisionGuard | null = null;
let guardService: PeerService | null = null;
let enabled: boolean | null = null;

function collisionEnabled(debug?: (message: string) => void): boolean {
	if (enabled !== null) return enabled;
	const raw = process.env.BG_TASKS_PEER_COLLISION;
	// On unless exactly "0": a guard that writes logs but never warns is worse
	// than either extreme. An unrecognized value is treated as on, once.
	enabled = raw !== "0";
	if (raw !== undefined && raw !== "" && raw !== "0" && raw !== "1") {
		debug?.(`BG_TASKS_PEER_COLLISION="${raw}" is not 0 or 1; treating it as enabled`);
	}
	return enabled;
}

/** The path a write/read tool call targets, or undefined for any other tool. */
function toolPath(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const record = input as Record<string, unknown>;
	return typeof record.path === "string" ? record.path : undefined;
}

/** Install the guard's listeners. Safe to call once per extension load. */
export function installCollisionGuard(pi: ExtensionAPI, options: CollisionHookOptions): void {
	const current = (): CollisionGuard | null => {
		const service = options.getPeerService();
		if (!service) {
			guard = null;
			guardService = null;
			return null;
		}
		if (guard && guardService === service) return guard;
		if (!collisionEnabled(options.debug)) {
			guard = null;
			guardService = null;
			return null;
		}
		const self = service.registry.self;
		guard = createCollisionGuard({
			registry: service.registry,
			session: { instanceId: self.instanceId, name: self.name, cwd: self.cwd },
			enabled: true,
			warn: (message) => {
				try {
					pi.sendMessage({ customType: "peer-collision", content: message, display: true }, { deliverAs: "steer", triggerTurn: false });
				} catch {
					// A session that cannot take a steer still keeps its write log.
				}
			},
		});
		guardService = service;
		return guard;
	};

	pi.on("tool_call", (event) => {
		current()?.onToolCall(event.toolName, event.toolCallId, toolPath(event.input));
	});

	pi.on("tool_execution_end", (event) => {
		current()?.onToolExecutionEnd(event.toolName, event.toolCallId, undefined, event.isError === true);
	});

	pi.on("session_shutdown", () => {
		guard = null;
		guardService = null;
	});
}
