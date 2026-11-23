import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SchedulerEntry } from "../lib/scheduler-restore.ts";

/** Minimal host stand-in: records sends, throws on demand to model a dead runtime. */
export function fakeHost(options: { stale?: boolean } = {}) {
	const sent: string[] = [];
	const appended: SchedulerEntry[] = [];
	const pi = {
		sendUserMessage: (prompt: string) => {
			if (options.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			sent.push(prompt);
		},
		appendEntry: (_type: string, data: SchedulerEntry) => {
			appended.push(data);
		},
	} as unknown as ExtensionAPI;
	return { pi, sent, appended };
}

export function fakeCtx(options: { idle: boolean; stale?: boolean }) {
	const ctx = {
		isIdle: () => {
			if (options.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			return options.idle;
		},
	} as unknown as ExtensionContext;
	return ctx;
}

export const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
