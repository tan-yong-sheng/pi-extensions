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
	/** The directory the session's tools resolve their relative paths
	 * against.
	 *
	 * The guard names a write the way the peer intent names it, and the
	 * two must agree: a write that the intent calls `src/app.ts` and the
	 * collision log calls `/other/src/app.ts` is two files, so a real
	 * collision would not be seen. The registration's own `cwd` is the
	 * process directory, which is not necessarily the session's. */
	sessionCwd?: () => string | undefined;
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

/** The path a write/read tool call targets, or undefined for any other tool.
 *
 * Two spellings are accepted, and both are real. The SDK's built-in file
 * tools name their parameter `path`, but the SDK's own renderers and this
 * repository's parsers also accept `file_path` (see
 * `model/tool-call-format.ts` and `protected-paths.ts`). A `read`, `write`
 * or `edit` call that names its parameter `file_path` would otherwise have
 * its target dropped here - from the collision guard's view of the write,
 * and from the peer's intent (ADR-0017). One place reads the key, so both
 * callers see the same file.
 *
 * The fallback does not widen the set of tools that are watched: both
 * callers gate on the tool name first, so a tool with another name is not
 * watched whatever its parameter is called. The gate is on the name and
 * not on the tool's origin, so a custom or MCP tool that happens to be
 * called `read`, `write` or `edit` is watched too - it names a path the
 * same way, and the peer has to know which file it is working on. */
export function toolPath(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const record = input as Record<string, unknown>;
	if (typeof record.path === "string") return record.path;
	return typeof record.file_path === "string" ? record.file_path : undefined;
}

/** Build the guard's callbacks. The caller owns the SDK wiring. */
export function createCollisionHook(options: CollisionHookOptions): CollisionHook {
	let guard: CollisionGuard | null = null;
	let guardService: PeerService | null = null;
	// The guard reads its own name from this object, so refreshing the
	// name in place reaches it without dropping its warning bookkeeping.
	let guardSession: { instanceId: string; name: string; cwd: string } | null = null;
	/** The name this session is addressed by, which is the one peers can
	 * resolve.
	 *
	 * The registration on disk is the authority, not the in-memory copy:
	 * a write can half-fail, and then the peers still read the older
	 * name while the session believes it published the new one. The
	 * read costs one small file, and the guard reads the peers'
	 * registrations on the same call anyway. */
	const publishedName = (service: PeerService): string => {
		const onDisk = service.registry.readPeer(service.registry.self.instanceId);
		return onDisk?.name ?? service.registration?.name ?? service.registry.self.name;
	};

	/** The name to start the guard with, without touching the disk.
	 *
	 * The guard is built lazily, possibly long before the first write, so
	 * the disk read waits for a call that actually needs the name. */
	const initialName = (service: PeerService): string =>
		service.registration?.name ?? service.registry.self.name;

	/** The guard, without touching the disk.
	 *
	 * Used where the guard may not exist yet and does not need to: creating
	 * one would read the registration file for nothing. */
	const existing = (): CollisionGuard | null => {
		const service = options.getPeerService();
		if (!service || !guard || guardService !== service) return null;
		return guard;
	};

	/**
	 * The guard for the current service, creating it if needed.
	 *
	 * `refreshName` says whether the published name should be read back
	 * from disk. The read is a file access, so it happens only where the
	 * name is about to be used - a write that can collide - and not on
	 * every tool event the hook sees.
	 */
	const current = (refreshName: boolean): CollisionGuard | null => {
		const service = options.getPeerService();
		if (!service) {
			guard = null;
			guardService = null;
			guardSession = null;
			return null;
		}
		if (guard && guardService === service) {
			if (refreshName && guardSession) {
				guardSession.name = publishedName(service);
				// The session's directory can arrive after the guard was
				// built: the guard is created on the first write, and a
				// session that starts in another directory reports it at
				// session_start. Keeping the two in step means the write
				// is named the way the intent names it.
				const cwd = options.sessionCwd?.();
				if (cwd) guardSession.cwd = cwd;
			}
			return guard;
		}
		if (options.enabled === false) {
			guard = null;
			guardService = null;
			guardSession = null;
			return null;
		}
		const self = service.registry.self;
		// The session's own directory wins over the registration's: it is
		// the directory the session's tools resolve against, so it is the
		// directory a write really lands in. The registration's `cwd` is
		// the process directory, which is the same thing in the ordinary
		// case and the wrong thing when the session runs elsewhere.
		guardSession = {
			instanceId: self.instanceId,
			name: initialName(service),
			cwd: options.sessionCwd?.() ?? self.cwd,
		};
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
			// The guard only acts on these three tools, and only when the
			// call names a path. Anything else is ignored here too, so the
			// hook does not read the registration for a tool the guard
			// would discard anyway.
			if (toolName !== "write" && toolName !== "edit" && toolName !== "read") return;
			const path = toolPath(input);
			if (!path) return;
			// The name is read back here because this is the call that can
			// collide and qualify the other peers with it. A read only
			// records the path, so it does not need the name.
			current(toolName === "write" || toolName === "edit")
				?.onToolCall(toolName, toolCallId, path);
		},
		onToolExecutionEnd(toolName, toolCallId, isError) {
			// The guard was already built by the matching tool call; the
			// name it holds is the one that call qualified with, so no
			// refresh is needed here.
			existing()?.onToolExecutionEnd(toolName, toolCallId, undefined, isError);
		},
		onShutdown() {
			guard = null;
			guardService = null;
			guardSession = null;
		},
	};
}
