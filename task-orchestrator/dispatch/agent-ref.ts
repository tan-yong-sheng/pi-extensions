// agent-ref.ts
//
// `agent://` read-only addressing alias: a human-readable reference that
// resolves to a numeric task id over the already-shaped session task list.
// Lives behind the existing pure status-read seam (the tool body fetches
// via `scopedTasks`, this decides *which* task is addressed), so no
// registry, no inbox files, no daemon-side state, no write path —
// mid-chain context stays pull-on-demand via the existing log/status read.
//
// Resolution: exact display-id match first (`agent://pueue:3`, `agent://3`),
// then unambiguous name-stem (prefix) match over the task's agent name. Ambiguity
// and misses are errors with candidates, never silent picks.

/** Minimal task shape the resolver reads: numeric id plus agent name. */
export type AgentRefTask = {
	id: number;
	agent?: string;
};

/** Parse the raw tool `id` param. Non-`agent://` values return undefined
 * so the existing numeric path keeps owning them untouched. */
function agentRefBody(value: string | undefined): string | undefined {
	const raw = (value || "").trim();
	if (!/^agent:\/\//i.test(raw)) return undefined;
	return raw.slice("agent://".length).trim();
}

function candidatesLine(tasks: AgentRefTask[]): string {
	const names = tasks.map((task) => (typeof task.agent === "string" && task.agent ? `pueue:${task.id} (${task.agent})` : `pueue:${task.id}`));
	return names.length > 0 ? ` Known tasks: ${names.join(", ")}.` : "";
}

/** Resolve an `agent://` reference to a numeric id. Returns null when the
 * input is not an `agent://` reference (caller falls back to the numeric
 * path); throws with candidates on ambiguous or missing references. */
export function resolveAgentRef(value: string | undefined, tasks: AgentRefTask[]): number | null {
	const body = agentRefBody(value);
	if (body === undefined) return null;
	if (!body) {
		throw new Error(`Empty agent reference: agent:// needs a task id or agent name.${candidatesLine(tasks)} Use action=list to see tasks.`);
	}
	const numeric = body.replace(/^pueue:/i, "");
	if (/^\d+$/.test(numeric) && Number.isSafeInteger(Number(numeric))) {
		const id = Number(numeric);
		const exact = tasks.find((task) => task.id === id);
		if (exact) return exact.id;
		// No exact id — fall through to the name-stem lookup below so an
		// agent literally named "123" stays addressable. The miss error
		// fires only when both paths miss.
	}
	const stem = body.toLowerCase();
	const hits = tasks.filter((task) => typeof task.agent === "string" && task.agent.toLowerCase().startsWith(stem));
	if (hits.length === 1) return hits[0]!.id;
	if (hits.length > 1) {
		throw new Error(`Ambiguous agent reference: agent://${body} matches ${hits.map((task) => `pueue:${task.id} (${task.agent})`).join(", ")}. Use the exact id (agent://pueue:<n>).`);
	}
	throw new Error(`Unknown agent reference: agent://${body}.${candidatesLine(tasks)} Use action=list to see tasks.`);
}
