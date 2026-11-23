// skill-drafter.ts — capture reusable procedures as reviewable skill drafts.
//
// Two entry points, one store:
//   1. `skill_draft` tool — the model saves a procedure it just worked out
//      (name + description + markdown body) into <root>/.drafts/<name>/SKILL.md.
//   2. turn_end auto-draft — when a tool call fails, a stub draft records the
//      failing command and error so the recovery procedure is not lost. Deduped
//      per session and capped, so a flaky command cannot flood the drafts dir.
//
// Drafts live in a dot-directory, which Pi's skill loader skips, so nothing here
// becomes a live skill by accident. `/skill-promote <name>` is the only way a
// draft turns into a real skill at <root>/<name>/SKILL.md — a human decision.
//
// Root defaults to ~/tan-yong-sheng/skills; SKILL_DRAFTER_ROOT overrides it
// (PI_SKILL_DRAFTER_ROOT is accepted as an alias so both sides agree).

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	buildSkillMarkdown,
	draftExists,
	listDrafts,
	promoteDraft,
	redactSecrets,
	skillsRoot,
	slugify,
	validateName,
	writeDraft,
	type SkillDraftFields,
} from "./lib/skill-draft.ts";

const MAX_AUTO_DRAFTS_PER_SESSION = 3;
const MAX_ERROR_CHARS = 600;
// Must match MAX_BODY_CHARS in lib/skill-draft.ts; the tool rejects larger bodies.
const MAX_BODY_CHARS = 64 * 1024;

function configuredRoot(): string {
	return process.env.SKILL_DRAFTER_ROOT ?? process.env.PI_SKILL_DRAFTER_ROOT ?? skillsRoot(homedir());
}

/** First line of a tool error, trimmed to something a draft title can carry. */
function errorHeadline(text: string): string {
	const line = redactSecrets(text).split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "tool error";
	return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function stubBody(toolName: string, command: string, errorText: string): string {
	return [
		"## What happened",
		`\`${toolName}\` failed during a session. This draft was auto-created from the failure; fill in the recovery procedure below.`,
		"",
		"## Evidence",
		"```",
		command.slice(0, MAX_ERROR_CHARS),
		"```",
		"Error:",
		"```",
		errorText.slice(0, MAX_ERROR_CHARS),
		"```",
		"",
		"## Steps",
		"1. TODO: describe the recovery that worked.",
		"",
		"## Verification",
		"- TODO: the command or check that proves the fix.",
	].join("\n");
}

/** Tool result text, flattened for the draft body. */
function resultText(result: { content?: unknown }): string {
	const content = result.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (part && typeof part === "object" && "text" in part && typeof (part as { text: unknown }).text === "string") {
					return (part as { text: string }).text;
				}
				return "";
			})
			.filter(Boolean)
			.join("\n");
	}
	return "";
}

export default function SkillDrafterExtension(pi: ExtensionAPI): void {
	const draftedSignatures = new Set<string>();
	let autoDrafts = 0;

	pi.registerTool({
		name: "skill_draft",
		label: "Save Skill Draft",
		description:
			"Save a reusable procedure as a skill DRAFT in the drafts folder (not a live skill). " +
			"Use when you worked out how to do something non-obvious that will recur: a fix, a " +
			"migration, a tool quirk, a verification recipe. The user reviews drafts and promotes " +
			"the good ones with /skill-promote. Do NOT use for facts or preferences — those belong " +
			"in memory, not skills.",
		promptSnippet: "Save a reusable procedure as a reviewable skill draft",
		parameters: Type.Object({
			name: Type.String({ description: "Skill name: lowercase letters, digits, single hyphens, max 64 chars." }),
			description: Type.String({ description: "One sentence, max 1024 chars: when to use this skill. This is the only field the skill index searches." }),
			body: Type.String({ description: "Markdown body: ## Steps, ## Pitfalls, ## Verification.", maxLength: MAX_BODY_CHARS }),
		}),
		execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
			const fields: SkillDraftFields = {
				name: params.name,
				description: params.description,
				body: params.body,
			};
			try {
				const path = writeDraft(configuredRoot(), fields);
				return {
					content: [{ type: "text" as const, text: `Draft saved to ${path}. It is not a live skill until the user runs /skill-promote ${fields.name}.` }],
					details: { path },
				};
			} catch (err) {
				return {
					content: [{ type: "text" as const, text: `Could not save draft: ${err instanceof Error ? err.message : String(err)}` }],
					details: {},
					isError: true,
				};
			}
		},
	});

	pi.on("turn_end", (event, ctx) => {
		if (event.outcome === "aborted") return;
		const failures = (event.toolResults ?? []).filter(
			(r) => r && typeof r === "object" && "isError" in r && (r as { isError?: boolean }).isError === true,
		);
		if (failures.length === 0) return;
		if (autoDrafts >= MAX_AUTO_DRAFTS_PER_SESSION) return;

		const root = configuredRoot();
		for (const result of failures) {
			if (autoDrafts >= MAX_AUTO_DRAFTS_PER_SESSION) break;
			const toolName = (result as { toolName?: string }).toolName ?? "tool";
			const errorText = resultText(result as { content?: unknown }).trim() || "(no error text captured)";
			// Dedupe on the failure signature so a retry loop cannot spam drafts.
			const signature = `${toolName}:${errorHeadline(errorText)}`;
			if (draftedSignatures.has(signature)) continue;
			draftedSignatures.add(signature);

			const name = `recover-${slugify(`${toolName}-${errorHeadline(errorText)}`)}`.slice(0, 64).replace(/-+$/g, "");
			if (validateName(name)) continue;
			if (draftExists(root, name)) { autoDrafts += 1; continue; }

			const rawCommand = (result as { details?: { command?: string } }).details?.command ?? "";
			const command = JSON.stringify(redactSecrets(rawCommand));
			const fields: SkillDraftFields = {
				name,
				description: `Draft recovery procedure for a ${toolName} failure: ${errorHeadline(errorText)}`.slice(0, 1024),
				body: stubBody(toolName, command === '""' ? "" : command.replace(/^"|"$/g, ""), redactSecrets(errorText)),
			};
			try {
				const path = writeDraft(root, fields);
				autoDrafts += 1;
				ctx.ui.notify(`skill-drafter: saved failure draft ${name} (${path}) — review with /skill-drafts, promote with /skill-promote ${name}`, "info");
			} catch {
				// Drafting is best-effort; never break a turn over it.
			}
		}
	});

	pi.registerCommand("skill-drafts", {
		description: "List skill drafts waiting for review",
		handler: async (_args, ctx) => {
			const drafts = listDrafts(configuredRoot());
			if (drafts.length === 0) {
				ctx.ui.notify("skill-drafter: no drafts.", "info");
				return;
			}
			for (const d of drafts) {
				ctx.ui.notify(`${d.name} — ${d.description} (${d.modified})`, "info");
			}
		},
	});

	pi.registerCommand("skill-promote", {
		description: "Promote a skill draft to a live global skill: /skill-promote <name>",
		getArgumentCompletions: (prefix: string) =>
			listDrafts(configuredRoot())
				.map((d) => d.name)
				.filter((n) => n.startsWith(prefix.trim()))
				.map((n) => ({ value: n, label: n, description: "promote draft to live skill" })),
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				ctx.ui.notify("Usage: /skill-promote <name> — see /skill-drafts", "warning");
				return;
			}
			try {
				const path = promoteDraft(configuredRoot(), name);
				ctx.ui.notify(`skill-drafter: promoted ${name} → ${path}. It is a live skill now.`, "info");
			} catch (err) {
				ctx.ui.notify(`skill-drafter: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});
}
