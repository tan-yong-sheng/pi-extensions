/**
 * Runtime presence check for the Pi SDK surface this repo actually uses.
 *
 * Why this exists: `lib/sdk-gate.ts` is entirely tsc-based. It catches a symbol
 * that no longer exists in the installed `.d.ts`, but it cannot catch a symbol
 * that typechecks and is nevertheless `undefined` at runtime under the copy Pi
 * aliases into its jiti loader — the exact failure the gate's own header
 * describes, where an SDK break is erased at load and arrives in a live session
 * as `undefined`. plan.md recorded that gap and named this shape as the fix.
 *
 * Scope: every runtime (value) symbol the owned code imports — 16 unique symbols
 * across 5 host modules, reached from 19 import sites. The 39 type-only imports
 * are erased by jiti and carry no runtime risk at all; the gate covers those.
 *
 * This is a check, not a wrapper. It imports the symbols directly, asserts they
 * are present, and reports. It deliberately does NOT re-export them: that would
 * be a pass-through layer, which the repo's own guide rejects. It passes the
 * deletion test in the informative direction — deleting it removes only the
 * alert, not any behaviour other code depends on.
 */
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getMarkdownTheme,
	isToolCallEventType,
	parseFrontmatter,
	withFileMutationQueue,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { StringEnum } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";

/** One missing symbol, reported by name so the fix is obvious. */
interface Missing {
	specifier: string;
	name: string;
}

/**
 * Deliberately re-imports the symbols rather than holding them in a map built
 * from dynamic access: a static import list is exactly what `lib/sdk-watch.ts`
 * greps for, so a symbol added here is automatically covered by the contract
 * snapshot with no second list to keep in sync.
 */
const REQUIRED: Record<string, Record<string, unknown>> = {
	"@earendil-works/pi-coding-agent": {
		CONFIG_DIR_NAME,
		getAgentDir,
		getMarkdownTheme,
		isToolCallEventType,
		parseFrontmatter,
		withFileMutationQueue,
	},
	"@earendil-works/pi-tui": {
		// Layout helpers used by the task-orchestrator overlay.
		matchesKey,
		truncateToWidth,
		visibleWidth,
		wrapTextWithAnsi,
		// Component constructors built with `new` in subagent.ts. These are
		// values, not types — omitting them was a real false negative.
		Container,
		Markdown,
		Spacer,
		Text,
	},
	"@earendil-works/pi-ai/compat": { StringEnum },
	typebox: { Type },
};

/**
 * Report every symbol that resolved to `undefined`.
 *
 * Only `undefined` counts as missing. A symbol that exists but holds a
 * falsy-but-valid value is not a seam break, and treating it as one would
 * produce a false alarm that trains the operator to ignore this check.
 */
export function findMissingSdkSymbols(): Missing[] {
	const missing: Missing[] = [];
	for (const [specifier, exports] of Object.entries(REQUIRED)) {
		for (const [name, value] of Object.entries(exports)) {
			if (value === undefined) missing.push({ specifier, name });
		}
	}
	return missing;
}

export default function sdkPresence(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		const missing = findMissingSdkSymbols();
		if (missing.length === 0) return;

		const detail = missing.map((m) => `  ${m.specifier} → ${m.name}`).join("\n");
		const message =
			`sdk-presence: ${missing.length} Pi SDK symbol(s) resolved to undefined at runtime. ` +
			`tsc passes on these, so this is a runtime-only break — most likely the running Pi ` +
			`and the typecheck copy of the SDK have diverged.\n${detail}\n` +
			`Run \`bun run watch-sdk\` and review before using extensions.`;

		// notify lives on ExtensionUIContext, not on ExtensionAPI — see
		// secret-guard/src/index.ts and task-orchestrator/index.ts for the same call.
		if (ctx.ui.notify) ctx.ui.notify(message, "error");
		else console.error(message);
	});
}
