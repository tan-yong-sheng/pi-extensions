// collision-hook.ts
//
// Seam: the guard's wiring, SDK-free. This module owns the lazy
// lifecycle — the guard needs the peer registry, which only exists once a
// session has started, so it is created on first use and rebuilt whenever
// the peer service instance changes.
//
// It stays SDK-free on purpose (CODING_STANDARDS.md §2): the listeners
// live in `index.ts`, the only file in this extension allowed to touch the
// Pi SDK. This module hands `index.ts` plain callbacks to call and takes
// plain callbacks to deliver a warning, so nothing here imports the host
// package.

import { createCollisionGuard, type CollisionGuard } from "./collision.ts";
import type { PeerService } from "./service.ts";

export type CollisionHookOptions = {
	/** The live peer service, or null before session_start / after shutdown. */
	getPeerService: () => PeerService | null;
	/** Deliver a warning to the agent. Non-blocking. */
	deliver: (message: string) => void;
	/** False disables the guard entirely: no log, no warning. */
	enabled?: boolean;
};

/** The callbacks `index.ts` wires to the Pi SDK's tool events. */
export type CollisionHook = {
	/** `pi.on("tool_call")` — warn before a write happens. */
	onToolCall(toolName: string, toolCallId: string, input: unknown): void;
	/** `pi.on("tool_execution_end")` — record the write, count the re-read. */
	onToolExecutionEnd(toolName: string, toolCallId: string, isError: boolean): void;
	/** `pi.on("session_shutdown")` — drop the guard. */
	onShutdown(): void;
};

/** The path a write/read tool call targets, or undefined for any other tool. */
export function toolPath(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const record = input as Record<string, unknown>;
	return typeof record.path === "string" ? record.path : undefined;
}

/** Build the guard's callbacks. The caller owns the SDK wiring. */
export function createCollisionHook(options: CollisionHookOptions): CollisionHook {
	let guard: CollisionGuard | null = null;
	let guardService: PeerService | null = null;
	// The guard reads its own name from this object, so refreshing the
	// name in place reaches it without dropping its warning bookkeeping.
	let guardSession: { instanceId: string; name: string; cwd: string } | null = null;

	/** The name this session is addressed by, which is the registered one:
	 * a derived name carries a discriminator that the requested name does
	 * not, and the guard matches peers against the name they can use. */
	const publishedName = (service: PeerService): string =>
		service.registration?.name ?? service.registry.self.name;

	const current = (): CollisionGuard | null => {
		const service = options.getPeerService();
		if (!service) {
			guard = null;
			guardService = null;
			guardSession = null;
			return null;
		}
		if (guard && guardService === service) {
			if (guardSession) guardSession.name = publishedName(service);
			return guard;
		}
		if (options.enabled === false) {
			guard = null;
			guardService = null;
			guardSession = null;
			return null;
		}
		const self = service.registry.self;
		guardSession = { instanceId: self.instanceId, name: publishedName(service), cwd: self.cwd };
		guard = createCollisionGuard({
			registry: service.registry,
			session: guardSession,
			enabled: true,
			warn: options.deliver,
		});
		guardService = service;
		return guard;
	};

	return {
		onToolCall(toolName, toolCallId, input) {
			current()?.onToolCall(toolName, toolCallId, toolPath(input));
		},
		onToolExecutionEnd(toolName, toolCallId, isError) {
			current()?.onToolExecutionEnd(toolName, toolCallId, undefined, isError);
		},
		onShutdown() {
			guard = null;
			guardService = null;
			guardSession = null;
		},
	};
}
