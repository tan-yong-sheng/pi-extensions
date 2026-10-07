// agent-inline.ts
//
// Phase 1 agent catalog: pi-minimal InlineAgent JSON gate (plan.md Next,
// agent catalog). Zero pi/typebox imports by design — subagent.ts is
// unimportable under plain `bun` (@earendil-works/pi-ai unresolvable),
// so the validator lives here and is unit-testable standalone. subagent.ts
// keeps only the TypeBox tool-schema shape + dispatch wiring; the
// validator below is the single gate, so `.md` correctness (Phase 2) is
// verified via this JSON path.
//
// Discard (Claude complexity, stays rejected): disallowedTools, skills,
// mcpServers, hooks, memory, isolation, background, maxTurns, color,
// effort, isLLMInvoked/llmOnly/userOnly gating.

export type InlineAgentSource = "inline";

export interface InlineAgent {
	name: string;
	description: string;
	prompt: string;
	tools?: string[];
	model?: string;
	blocking?: boolean;
}

export interface InlineAgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	blocking?: boolean;
	systemPrompt: string;
	source: InlineAgentSource;
	filePath: string;
}

/** Field-specific validation; returns the error message or null when valid. */
export function validateInlineAgent(obj: unknown): string | null {
	if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
		return "agentInline must be an object with name, description, prompt.";
	}
	const o = obj as Record<string, unknown>;
	if (typeof o.name !== "string" || !o.name.trim() || /[;\r\n]/.test(o.name)) {
		return 'agentInline.name must be a non-empty string without ";"/newlines (agent id, unique within source; ";" is the label delimiter).';
	}
	if (typeof o.description !== "string" || !o.description.trim()) {
		return "agentInline.description must be a non-empty string (whenToUse — shown for LLM discovery).";
	}
	if (typeof o.prompt !== "string" || !o.prompt.trim()) {
		return "agentInline.prompt must be a non-empty string (system prompt = .md body).";
	}
	if (o.tools !== undefined) {
		if (!Array.isArray(o.tools) || o.tools.some((t) => typeof t !== "string" || !(t as string).trim() || /[\s,;]/.test(t as string))) {
			return "agentInline.tools must be an array of non-empty tool names (no whitespace/commas/semicolons), or omitted. Unknown names are rejected at dispatch by Pi.";
		}
	}
	if (o.model !== undefined && (typeof o.model !== "string" || !o.model.trim())) {
		return "agentInline.model must be a non-empty provider/model string, or omitted to inherit.";
	}
	if (o.blocking !== undefined && typeof o.blocking !== "boolean") {
		return "agentInline.blocking must be a boolean (true = run inline, false = run background), or omitted for the default.";
	}
	return null;
}

/** Pure mapping: validated InlineAgent → ephemeral config. No fs, no async. */
export function inlineAgentToConfig(agent: InlineAgent): InlineAgentConfig {
	return {
		name: agent.name,
		description: agent.description,
		...(agent.tools !== undefined ? { tools: [...agent.tools] } : {}),
		...(agent.model !== undefined ? { model: agent.model } : {}),
		...(agent.blocking !== undefined ? { blocking: agent.blocking } : {}),
		systemPrompt: agent.prompt,
		source: "inline",
		filePath: `<inline:${agent.name}>`,
	};
}

/**
 * Combined sync gate: validate + map. Returns `{ error }` on a bad field
 * (dispatch surfaces it as isError); model canonicalization stays async at
 * the dispatch site via the existing resolveSubagentModel (fail-open).
 */
export function createAgentFromJson(obj: unknown): InlineAgentConfig | { error: string } {
	const invalid = validateInlineAgent(obj);
	if (invalid) return { error: invalid };
	return inlineAgentToConfig(obj as InlineAgent);
}
