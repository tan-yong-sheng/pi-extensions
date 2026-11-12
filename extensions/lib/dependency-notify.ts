/**
 * The one place a missing external binary is reported.
 *
 * Every extension that needs a CLI has to say something when the CLI is
 * absent: a silent failure is indistinguishable from a working guard, and a
 * binary that is missing is a fact about the machine that does not change
 * between pushes. Before this module each consumer wrote its own sentence,
 * its own dedup rule, and its own delivery choice — four extensions, four
 * slightly different messages, and no shared record of what was already
 * said.
 *
 * What lives here:
 *   - `missingDependencyMessage` builds the sentence from the dependency
 *     contract in `lib/binary-deps.ts` plus whatever the caller knows about
 *     its own impact.
 *   - `createDependencyReporter` adds the once-per-session rule and the
 *     delivery seam.
 *
 * What deliberately does not live here:
 *   - The resolution policy. `lib/resolve-bin.ts` stays pure: it answers
 *     "is the binary there" and never announces anything. `resolve` below is
 *     a convenience wrapper for callers that have no resolver of their own;
 *     a caller that already caches or injects one passes it in.
 *   - The delivery policy. The caller owns it — a guard routes a report
 *     through its own warner (TUI or stderr), while a feature surface may
 *     notify directly. This module decides *what* is said and *how often*,
 *     not *where* it goes.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findBinaryDependency } from "./binary-deps.ts";
import { resolveExecutable } from "./resolve-bin.ts";

/** What the caller knows about the binary it needs. */
export interface MissingDependency {
	/** Executable name as it appears on PATH. */
	name: string;
	/**
	 * What the consumer loses without the binary, as one clause completing
	 * "so …" ("the pull request size cannot be measured"). Defaults to the
	 * contract's `degradeMode` for the same binary, which is the fact every
	 * consumer of that binary shares.
	 */
	impact?: string;
	/**
	 * Extra guidance the contract cannot know — a config flag that replaces
	 * the binary, or a manual workaround. Appended after the impact.
	 */
	hint?: string;
	/**
	 * Where to install the binary. Defaults to the contract's `source`.
	 */
	install?: string;
}

export interface DependencyReporterOptions {
	/** Names the consumer in every report, e.g. "pr size guard". */
	consumer: string;
	/** Where a report goes. The caller owns the delivery policy. */
	deliver: (ctx: ExtensionContext, message: string) => void;
}

export interface DependencyReporter {
	/**
	 * Resolve a binary and report a miss once per session.
	 *
	 * `resolve` is the caller's own resolver when it has one (a cached lookup,
	 * or an injected seam a test drives); otherwise the contract's env-var
	 * override and `resolveExecutable` are used. Returns the resolved path,
	 * or `null` when the binary is absent — in which case the miss is
	 * reported.
	 */
	resolve(
		ctx: ExtensionContext,
		dependency: MissingDependency,
		options?: { resolve?: () => string | null },
	): string | null;
	/**
	 * Report a binary as missing, once per session. A repeat report of the
	 * same binary is dropped, so a session that pushes repeatedly does not
	 * repeat the same line.
	 */
	report(ctx: ExtensionContext, dependency: MissingDependency): void;
}

/**
 * The session the report belongs to.
 *
 * `ExtensionContext` carries the session manager, but a caller may hand in a
 * partial context (a test does), so the lookup is optional. Without a session
 * id every report shares one key: the dedup still holds for the lifetime of
 * the reporter, which is the weaker but safe rule.
 */
function sessionKey(ctx: ExtensionContext): string {
	const manager = (
		ctx as { sessionManager?: { getSessionId?: () => string | undefined } } | undefined
	)?.sessionManager;
	const id = manager?.getSessionId?.();
	return id ?? "";
}

/** One clause as a sentence: trimmed, with exactly one trailing period. */
function sentence(text: string): string {
	const trimmed = text.trim().replace(/\.+$/, "");
	return trimmed.length > 0 ? `${trimmed}.` : "";
}

/**
 * The contract's `degradeMode` is written as a sentence ("Background tasks do
 * not start."); embedded after "so" it reads as a clause, so the leading
 * capital is dropped. An acronym keeps its casing: "FAIL-OPEN" must not
 * become "fAIL-OPEN".
 */
function asClause(text: string): string {
	const trimmed = text.trim().replace(/\.+$/, "");
	const first = trimmed.charAt(0);
	const second = trimmed.charAt(1);
	const lowered =
		first >= "A" && first <= "Z" && second >= "a" && second <= "z"
			? first.toLowerCase() + trimmed.slice(1)
			: trimmed;
	return sentence(lowered);
}

/**
 * The message for one missing binary.
 *
 * The impact defaults to the contract's `degradeMode`, so a consumer that
 * has nothing specific to add still says something true. The install line
 * defaults to the contract's `source`, which is the project page rather than
 * a package-manager recipe — `lib/install-deps.ts` owns the recipe.
 */
export function missingDependencyMessage(
	consumer: string,
	dependency: MissingDependency,
): string {
	const contract = findBinaryDependency(dependency.name);
	const impact = dependency.impact ?? contract?.degradeMode;
	const install = dependency.install ?? contract?.source;
	const clause = impact ? asClause(impact) : sentence("the extension cannot run");
	const parts = [`${consumer}: \`${dependency.name}\` was not found, so ${clause}`];
	if (dependency.hint) parts.push(sentence(dependency.hint));
	if (install) parts.push(`Install ${dependency.name}: ${install}.`);
	return parts.join(" ");
}

/**
 * A reporter scoped to one consumer. Create one per extension activation:
 * the dedup set lives on the returned object, so a reload starts clean.
 *
 * The dedup is keyed by session, not by extension load: `session_start`
 * runs again for every `/new`, and a binary that is still missing has to be
 * announced again to whoever is now looking at the screen. A reload keeps
 * the session, but the reporter is rebuilt, so it reports again too.
 */
export function createDependencyReporter(
	options: DependencyReporterOptions,
): DependencyReporter {
	const reported = new Set<string>();

	function report(ctx: ExtensionContext, dependency: MissingDependency): void {
		const key = sessionKey(ctx) + "::" + dependency.name;
		if (reported.has(key)) return;
		reported.add(key);
		options.deliver(ctx, missingDependencyMessage(options.consumer, dependency));
	}

	return {
		report,
		resolve(ctx, dependency, resolveOptions = {}) {
			const resolved = resolveOptions.resolve
				? resolveOptions.resolve()
				: resolveExecutable({
						envVar: findBinaryDependency(dependency.name)?.envVar || undefined,
						names: dependency.name,
					});
			if (resolved !== null) return resolved;
			report(ctx, dependency);
			return null;
		},
	};
}
