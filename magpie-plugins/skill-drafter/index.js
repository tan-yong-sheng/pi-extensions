// magpie plugin: skill-drafter
//
// Gives every agent on this machine (Claude Code, Codex, Gemini CLI, Cursor, ...)
// the same skill-draft tools the Pi extension provides:
//   skill_drafter_skill_draft  — save a reusable procedure as a reviewable draft
//   skill_drafter_skill_drafts — list drafts waiting for review
//
// There is deliberately NO promote tool. Promotion moves a draft into the live
// skills directory, where its text becomes instructions every future agent
// session loads; that must stay a human decision (`/skill-promote` in Pi). An
// agent that can draft and promote in one turn turns any untrusted page it read
// into a persistent, cross-session instruction.
//
// Drafts live in <root>/.drafts/, a dot-directory that skill loaders skip, so a
// draft is inert until a human promotes it.
//
// Install:  magpie plugin add /path/to/pi-extensions/magpie-plugins/skill-drafter
// Root:     SKILL_DRAFTER_ROOT (or PI_SKILL_DRAFTER_ROOT) env var, default
//           ~/tan-yong-sheng/skills — the same two names the Pi side reads, so
//           both sides always see the same drafts.
// Shared logic: ../../extensions/lib/skill-draft.ts (Bun resolves the .ts import).

import { homedir } from "node:os";
import { listDrafts, skillsRoot, writeDraft } from "../../extensions/lib/skill-draft.ts";

function root() {
	return process.env.SKILL_DRAFTER_ROOT ?? process.env.PI_SKILL_DRAFTER_ROOT ?? skillsRoot(homedir());
}

function ok(text) {
	return text;
}

function fail(err) {
	return `error: ${err instanceof Error ? err.message : String(err)}`;
}

export const SkillDrafter = async () => ({
	tool: {
		skill_draft: {
			description:
				"Save a reusable procedure as a skill DRAFT (not a live skill). Use when you worked out " +
				"how to do something non-obvious that will recur: a fix, a migration, a tool quirk, a " +
				"verification recipe. A human reviews drafts and promotes the good ones. Do NOT use for " +
				"facts or preferences — those belong in memory, not skills.",
			args: {
				name: { type: "string", description: "Skill name: lowercase letters, digits, single hyphens, max 64 chars." },
				description: { type: "string", description: "One sentence, max 1024 chars: when to use this skill." },
				body: { type: "string", description: "Markdown body: ## Steps, ## Pitfalls, ## Verification." },
			},
			async execute(args) {
				try {
					const path = writeDraft(root(), {
						name: args.name,
						description: args.description,
						body: args.body,
					});
					return ok(`Draft saved to ${path}. It stays inert until a human promotes it (in Pi: /skill-promote ${args.name}).`);
				} catch (err) {
					return fail(err);
				}
			},
		},
		skill_drafts: {
			description: "List skill drafts waiting for human review.",
			args: {},
			async execute() {
				try {
					const drafts = listDrafts(root());
					if (drafts.length === 0) return ok("No drafts.");
					return ok(drafts.map((d) => `${d.name} — ${d.description} (${d.modified})`).join("\n"));
				} catch (err) {
					return fail(err);
				}
			},
		},
	},
});
