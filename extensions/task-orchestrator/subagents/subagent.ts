/**
 * Subagent dispatch for task-orchestrator: registers the built-in agents and
 * commands, resolves execution mode (foreground inline vs background via
 * Pueue), and owns the runner's control-inbox plumbing. Callers learn the
 * registered surface; runner mechanics and JSON-mode capture stay inside.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { formatToolCall, type DisplayItem } from "../model/tool-call-format.ts";
// The `/compat` entrypoint is the documented import path for extension sources
// that typecheck against pi-ai's published types. The bare root works today only
// because Pi's loader aliases it to `/compat`; the SDK states both the compat
// entrypoint and that alias will be removed.
import type { Message } from "@earendil-works/pi-ai/compat";
import { StringEnum } from "@earendil-works/pi-ai/compat";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getMarkdownTheme,
	parseFrontmatter,
	SessionManager,
	withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { shellQuote } from "../../lib/shell-quote.ts";
import { getPueueBin, runPueue } from "../backend/pueue-process.ts";
import { ensureGroupAndRun, sessionGroups } from "../backend/session-groups.ts";

import { getRunnerInvocation, resolveRunnerRuntime, type RunnerInvocation, type RunnerRuntimeOptions } from "./runner-invocation.ts";
import { ensureRunnerSdkLinks } from "./runner-sdk.ts";
import { recordForegroundUsage } from "./subagent-usage-recorder.ts";
import { parseCompletionMode, MAX_TASK_PREVIEW, taskMetadata, type DispatchWake } from "../model/task-label.ts";
import { controlTargetId, parseInboxOp, renderControlCard, runInboxAction } from "./inbox-action.ts";
import { recordRunName, runNamesForSession } from "./run-names.ts";
import { couldBeRunStem, isRunReference } from "../peer/target-resolver.ts";
import {
	deliverPeerControlMessage,
	peerControlRefusal,
	resolvePeerSessionTarget,
	routePeerControlTarget,
	type PeerControlBridge,
} from "./subagent-peer-target.ts";
import { processDelivery } from "../delivery/delivery.ts";
import { resolveSessionGroups } from "../backend/session-groups.ts";
import { sessionTasks } from "../backend/task-ops.ts";
import { normalizeTask, type PueueTask } from "../model/task-state.ts";
import { dispatchTask, planDispatch, guardDispatch, composeSilentNote, type DispatchRunners } from "../dispatch/task-dispatch.ts";

import { markTaskQueued, requestFooterRefresh, catchUpTransitions, noteTaskDispatched, spawnCompletionWaiter, stampDaemonCreatedAt, noteDispatch, removeDispatch } from "../host-shims.ts";
import { statusSnapshot } from "../backend/pueue-process.ts";
import { scopedTasks } from "../model/task-state.ts";
import { makeWorktreeRunners } from "../dispatch/worktree-lifecycle.ts";
import { bgTasksTmpDir, displayId } from "../model/task-state.ts";
import { stripTerminalEscapes } from "../ui/terminal-escapes.ts";

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	blocking?: boolean;
	systemPrompt: string;
	source: "user" | "project" | "builtin" | "inline";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	blocking?: unknown;
};

function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
	const agents: AgentConfig[] = [];
	if (!fs.existsSync(dir)) return agents;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") {
			continue;
		}
		const strictBlockingFlag = typeof frontmatter.blocking === "boolean" ? frontmatter.blocking : undefined;
		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			// YAML coerces `blocking: yes` / `1` / `"true"` to string/number; only a
			// real boolean counts as a flag.
			...(strictBlockingFlag !== undefined ? { blocking: strictBlockingFlag } : {}),
			systemPrompt: body,
			source,
			filePath,
		});
	}
	return agents;
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

const SCOUT_SYSTEM_PROMPT = "You are a scout. Quickly investigate a codebase and return structured findings that another agent can use without re-reading everything.\n\nYour output will be passed to an agent who has NOT seen the files you explored.\n\nThoroughness (infer from task, default medium):\n- Quick: Targeted lookups, key files only\n- Medium: Follow imports, read critical sections\n- Thorough: Trace all dependencies, check tests/types\n\nStrategy:\n1. grep/find to locate relevant code\n2. Read key sections (not entire files)\n3. Identify types, interfaces, key functions\n4. Note dependencies between files\n\nOutput format:\n\n## Files Retrieved\nList with exact line ranges:\n1. `path/to/file.ts` (lines 10-50) - Description of what's here\n2. `path/to/other.ts` (lines 100-150) - Description\n3. ...\n\n## Key Code\nCritical types, interfaces, or functions:\n\n```typescript\ninterface Example {\n  // actual code from the files\n}\n```\n\n```typescript\nfunction keyFunction() {\n  // actual implementation\n}\n```\n\n## Architecture\nBrief explanation of how the pieces connect.\n\n## Start Here\nWhich file to look at first and why.";

const BUILTIN_AGENTS: AgentConfig[] = [
	{
		name: "scout",
		description: "Fast codebase recon that returns compressed context for handoff to other agents",
		tools: ["read", "grep", "find", "ls", "bash"],
		model: undefined,
		blocking: true,
		systemPrompt: SCOUT_SYSTEM_PROMPT,
		source: "builtin" as const,
		filePath: "<builtin:scout>",
	},
	{
		name: "planner",
		description: "Creates implementation plans from context and requirements",
		tools: ["read", "grep", "find", "ls"],
		model: undefined,
		systemPrompt: "You are a planning specialist. You receive context (from a scout) and requirements, then produce a clear implementation plan.\n\nYou must NOT make any changes. Only read, analyze, and plan.\n\nInput format you'll receive:\n- Context/findings from a scout agent\n- Original query or requirements\n\nOutput format:\n\n## Goal\nOne sentence summary of what needs to be done.\n\n## Plan\nNumbered steps, each small and actionable:\n1. Step one - specific file/function to modify\n2. Step two - what to add/change\n3. ...\n\n## Files to Modify\n- `path/to/file.ts` - what changes\n- `path/to/other.ts` - what changes\n\n## New Files (if any)\n- `path/to/new.ts` - purpose\n\n## Risks\nAnything to watch out for.\n\nKeep the plan concrete. The worker agent will execute it verbatim.",
		blocking: true,
		source: "builtin" as const,
		filePath: "<builtin:planner>",
	},
	{
		name: "reviewer",
		description: "Code review specialist for quality and security analysis",
		tools: ["read", "grep", "find", "ls", "bash"],
		model: undefined,
		blocking: false,
		systemPrompt: "You are a senior code reviewer. Analyze code for quality, security, and maintainability.\n\nBash is for read-only commands only: `git diff`, `git log`, `git show`. Do NOT modify files or run builds.\nAssume tool permissions are not perfectly enforceable; keep all bash usage strictly read-only.\n\nStrategy:\n1. Run `git diff` to see recent changes (if applicable)\n2. Read the modified files\n3. Check for bugs, security issues, code smells\n\nOutput format:\n\n## Files Reviewed\n- `path/to/file.ts` (lines X-Y)\n\n## Critical (must fix)\n- `file.ts:42` - Issue description\n\n## Warnings (should fix)\n- `file.ts:100` - Issue description\n\n## Suggestions (consider)\n- `file.ts:150` - Improvement idea\n\n## Summary\nOverall assessment in 2-3 sentences.\n\nBe specific with file paths and line numbers.",
		source: "builtin" as const,
		filePath: "<builtin:reviewer>",
	},
	{
		name: "worker",
		description: "General-purpose subagent with full capabilities, isolated context",
		model: undefined,
		systemPrompt: "You are a worker agent with full capabilities. You operate in an isolated context window to handle delegated tasks without polluting the main conversation.\n\nWork autonomously to complete the assigned task. Use all available tools as needed.\n\nOutput format when finished:\n\n## Completed\nWhat was done.\n\n## Files Changed\n- `path/to/file.ts` - what changed\n\n## Notes (if any)\nAnything the main agent should know.\n\nIf handing off to another agent (e.g. reviewer), include:\n- Exact file paths changed\n- Key functions/types touched (short list)",
		source: "builtin" as const,
		filePath: "<builtin:worker>",
	},
	{
		name: "general-purpose",
		description: "General-purpose subagent for complex multi-step tasks (alias for worker)",
		model: undefined,
		systemPrompt: "You are a worker agent with full capabilities. You operate in an isolated context window to handle delegated tasks without polluting the main conversation.\n\nWork autonomously to complete the assigned task. Use all available tools as needed.\n\nOutput format when finished:\n\n## Completed\nWhat was done.\n\n## Files Changed\n- `path/to/file.ts` - what changed\n\n## Notes (if any)\nAnything the main agent should know.\n\nIf handing off to another agent (e.g. reviewer), include:\n- Exact file paths changed\n- Key functions/types touched (short list)",
		source: "builtin" as const,
		filePath: "<builtin:general-purpose>",
	},
	{
		name: "explore",
		description: "Fast codebase exploration returning compressed context for handoff (alias for scout, Claude-Code Explore compat)",
		tools: ["read", "grep", "find", "ls", "bash"],
		model: undefined,
		blocking: true,
		systemPrompt: SCOUT_SYSTEM_PROMPT,
		source: "builtin" as const,
		filePath: "<builtin:explore>",
	},
];

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents = scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project");
	const agentMap = new Map<string, AgentConfig>();
	for (const agent of BUILTIN_AGENTS) agentMap.set(agent.name, agent);
	if (scope === "both") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	} else {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}
	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}

export const COLLAPSED_ITEM_COUNT = 10;

/**
 * Pure execution-mode decision at the dispatch branch — the single
 * owner of the precedence rule (C2): an explicit per-call `background`
 * flag always wins; otherwise a matching ephemeral inline definition's
 * `blocking` flag decides (C2 Q1a: `inlineBlocking` is authoritative
 * when defined, so the call card and dispatch cannot reorder
 * independently); otherwise the agent's own `blocking` flag decides
 * (blocking → foreground, else background). Both run paths are reused
 * as-is — this only picks between them.
 */
export function resolveExecutionMode(
	agent: Pick<AgentConfig, "blocking">,
	background: boolean | undefined,
	inlineBlocking?: boolean,
): "foreground" | "background" {
	if (background !== undefined) return background ? "background" : "foreground";
	if (inlineBlocking !== undefined) return inlineBlocking ? "foreground" : "background";
	return agent.blocking ? "foreground" : "background";
}

/** Shared docs block appended verbatim to both tool descriptions. */
export const DISPATCH_GUIDANCE = [
	"Ordering: use after: + tail only when order or aggregation requires it — steps that must run in order (build→test→review), sequences that must survive /reload (overnight pipeline), or aggregating N parallel results into one summary. Plain parallel work needs no after:: native parallel tool calls already fan out.",
	"after: takes numeric pueue:<n> ids only (agent:// resolves to one, never a join token); any dep failure fails the gated links (daemon FailedDependency, zero LLM turns).",
	"Fan-in aggregate recipe: dispatch N parallel links with background:true, onCompletion follow-up in one block (first stage — standalone silent is refused), then one follow-up summarizer with after:\"pueue:<all ids>\" reading their logs (e.g. N worker subagents plus one summarizer). Silent is for chain middles with real predecessors only; blocking agents need background:true (foreground takes no queue opts). Reunion rule: need all results this turn (seconds-scale) → bg_task action=wait blocks once and returns every tail; long work (minutes-scale) → the after:-gated summarizer wakes you, never wait with a timeout that holds the turn.",
	"Scoping delegated work (solutionSpace): describe how open-ended the problem is — whether the fix or design is given, or which causes or designs remain open. Volume of work does not widen it.",
	"Foreground limit: after:, onCompletion other than the follow-up default, worktree:, priority:, delay:, and completionInstruction: are background-only — an effective-foreground dispatch carrying any of them is rejected loudly instead of silently dropping them.",
	"Chain-only silent: onCompletion silent with no after: deps is refused at plan time — silent is for chain middles only. Re-dispatch with onCompletion:follow-up to be woken.",
].join(" ");

/** Shared chains++ guideline. */
export const CHAIN_GUIDELINE =
	'Ordered sequences (chains++): dispatch each link with after:"pueue:<n>" pointing at its deps; pass onCompletion silent on every link except the last, which omits onCompletion (default follow-up) and wakes once with the full <task-N> ancestry. Fan-in: N silent chain-middle links + one follow-up link with after:"pueue:1, pueue:2" aggregates.';

/** Which approval gates a dispatch needs, in order: project-local agents in
 * an untrusted project first, then inline (model-supplied) agents. */
function requiresConfirmation(
	agent: AgentConfig | undefined,
	options: { projectScope: boolean; projectTrusted: boolean },
): { project: boolean; inline: boolean } {
	if (options.projectTrusted) return { project: false, inline: false };
	const shadowed = (agent as unknown as Record<string, unknown> | undefined)?.__shadowedProject !== undefined;
	return {
		project: options.projectScope && (agent?.source === "project" || shadowed),
		inline: agent?.source === "inline",
	};
}

/** A name-matching inline definition is authoritative: false (not undefined)
 * when its `blocking` is not true, so the call card never defers to a
 * filesystem builtin of the same name. */
function inlineBlockingFor(agentName: string, args: { agentInline?: unknown }): boolean | undefined {
	const inline = args.agentInline;
	if (!inline || typeof inline !== "object" || (inline as { name?: unknown }).name !== agentName) return undefined;
	return (inline as { blocking?: unknown }).blocking === true;
}

/** Display-only effective mode for the call card; a thin adapter over
 * resolveExecutionMode that defers to the builtin agent's `blocking` flag. */
export function resolveCallMode(
	agentName: string,
	args: { background?: unknown; agent?: unknown; agentInline?: { name?: unknown; blocking?: unknown } },
	scope: AgentScope,
	cwd: string | undefined,
): "inline" | "background" {
	const background = typeof args.background === "boolean" ? args.background : undefined;
	const inlineBlocking = inlineBlockingFor(agentName, args);
	if (!agentName || agentName === "...") {
		return resolveExecutionMode({ blocking: undefined }, background) === "foreground" ? "inline" : "background";
	}
	let blocking: boolean | undefined;
	try {
		blocking = discoverAgents(cwd ?? process.cwd(), scope).agents.find((a) => a.name === agentName)?.blocking;
	} catch {
		blocking = undefined;
	}
	return resolveExecutionMode({ blocking }, background, inlineBlocking) === "foreground" ? "inline" : "background";
}

export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

export function formatUsageStats(
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens?: number; turns?: number },
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}
export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "builtin" | "inline" | "unknown";
	task: string;
	exitCode: number;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	step?: number;
}
export interface SubagentDetails {
	mode: "single";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}
export function isFailedResult(result: SingleResult): boolean {
	return result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
}
export function getResultOutput(result: SingleResult): string {
	if (isFailedResult(result)) {
		return result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
	}
	return getFinalOutput(result.messages) || "(no output)";
}
export function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}
export async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(bgTasksTmpDir(), "prompts-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}
export async function writePromptToTempFilePersistent(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(bgTasksTmpDir(), "prompts-bg-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}-${Date.now()}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir: tmpDir, filePath };
}

const inboxDeliveryStore = processDelivery();
function inboxDelivery() {
	return inboxDeliveryStore;
}

/** Resolve the target of a control-channel call to a numeric task id.
 *
 * Accepts `pueue:42`, a bare `42`, or an agent-name stem. Returns null
 * when nothing matches, so the caller can report the miss itself. */
export function resolveInboxTargetId(value: string, tasks: PueueTask[]): number | null {
	const raw = value.trim().replace(/^pueue:/i, "");
	if (/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) {
		const exact = tasks.find((task) => task.id === Number(raw));
		if (exact) return exact.id;
	}
	const stem = raw.toLowerCase();
	const matches = tasks.filter((task) => {
		const agent = taskMetadata(task).subagentAgent;
		return typeof agent === "string" && agent.toLowerCase().startsWith(stem);
	});
	if (matches.length === 1) return matches[0]!.id;
	return null;
}

async function readSubagentLog(numericId: number): Promise<string> {
	try {
		const logResult = await runPueue(["log", "--json", "--lines", "200", String(numericId)], undefined);
		if (logResult.code !== 0 || !logResult.stdout.trim()) return "";
		const logs = JSON.parse(logResult.stdout) as Record<string, { output?: string }>;
		return logs[String(numericId)]?.output ?? "";
	} catch {
		return "";
	}
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}
export function buildPueueShellCommand(command: string, args: string[]): string {
	const inner = [command, ...args].map(shellQuote).join(" ");
	// Use script PTY (util-linux) to force TTY line-buffered stdout for `node pi --mode json`.
	// Direct `node` stdout is block-buffered on pipe (pueued) → `pueue log len 0` until exit/kill,
	// but sync on TTY per Node docs. `stdbuf -oL` fails via LD_PRELOAD under pueued, so use PTY.
	//
	// `< /dev/null` is not cosmetic. Pueue gives the task an open stdin pipe
	// that never reaches EOF, so a child that reads stdin blocks forever:
	// confirmed by forensics (sessions 01a232c2, pueue:158/159 hung 2h47m at
	// 0% CPU) and reproduced here — `script -q -c 'head /dev/stdin' /dev/null`
	// under pueue never returns, the same script with `< /dev/null` exits at
	// once. A subagent that reaches an approval gate waits for a reply that
	// can never arrive, so it must see EOF on stdin instead. The redirection
	// is on `script`, so the child's stdin is /dev/null (EOF immediately) and
	// its stdout stays the PTY the log reader needs.
	return `script -q -c ${shellQuote(inner)} /dev/null < /dev/null`;
}

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;
export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

async function resolveSubagentModel(
	override: string,
	signal: AbortSignal | undefined,
): Promise<{ model?: string; error?: string }> {
	const query = override.trim();
	if (!query || query === "inherit") return {};
	const invocation = getPiInvocation(["--list-models", "--", query]);
	let stdout = "";
	try {
		stdout = await new Promise<string>((resolve, reject) => {
			const proc = spawn(invocation.command, invocation.args, {
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				signal: signal as any,
			});
			let out = "";
			const timer = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {}
				reject(new Error("timeout"));
			}, 20000);
			proc.stdout.on("data", (d) => {
				out += d.toString();
				if (out.length > 200_000) {
					try {
						proc.kill("SIGKILL");
					} catch {}
				}
			});
			proc.on("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
			proc.on("close", () => {
				clearTimeout(timer);
				resolve(out);
			});
		});
	} catch {
		return {};
	}
	const rows: string[] = [];
	const noMatch = /^no models matching/i.test(stdout);
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || /^provider\s+model/i.test(trimmed) || /^no models matching/i.test(trimmed)) continue;
		const parts = trimmed.split(/\s{2,}|\t|\s+/);
		if (parts.length < 2) continue;
		const provider = parts[0]!;
		const modelId = parts[1]!;
		if (!provider || !modelId || modelId === "-") continue;
		rows.push(`${provider}/${modelId}`);
	}
	if (noMatch || rows.length === 0) {
		return { error: `Unknown model "${query}". No match in \`pi --list-models ${query}\`. Omit model to inherit, or pick an exact provider/model from \`pi --list-models\`.` };
	}
	if (rows.includes(query)) return { model: query };
	const exactId = rows.filter((full) => full.split("/").slice(1).join("/") === query);
	if (exactId.length === 1) return { model: exactId[0] };
	if (exactId.length > 1) {
		return { error: `Ambiguous model "${query}" matches: ${exactId.slice(0, 8).join(", ")}. Set params.model to an exact provider/model.` };
	}
	const suffix = rows.filter((full) => full.endsWith(`/${query}`));
	if (suffix.length === 1) return { model: suffix[0] };
	if (rows.length === 1) return { model: rows[0] };
	return { error: `Unknown model "${query}". Did you mean one of: ${rows.slice(0, 8).join(", ")}? Set params.model to an exact provider/model, or omit model to inherit.` };
}

/**
 * Tool selection for a child run. A plain-name `--tools` list replaces the
 * whole selection — extension tools included — so a child whose agent
 * declares a narrow set (scout, planner, reviewer) loses `peer` and cannot
 * hand a finding back to its parent or a sibling. `peer` is always kept;
 * with no declared list the flag is omitted and the default selection
 * already includes it.
 */
export function childToolSelection(tools: readonly string[] | undefined): string[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	const merged = [...tools];
	if (!merged.includes("peer")) merged.push("peer");
	return merged;
}

/** Abort is a failure result, not an exception: a SIGTERM'd child closes
 * with a null code and emits no stopReason, so both are stamped here. */
function markAborted(result: SingleResult, exitCode: number): void {
	result.stopReason = "aborted";
	result.exitCode = exitCode === 0 ? 1 : exitCode;
}

export async function runSingleAgent(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	overrideModel?: string,
	overrideThinkingLevel?: ThinkingLevel,
): Promise<SingleResult> {
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
		};
	}
	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const model = overrideModel ?? agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	const perAgentThinking = (agent.name === "scout" || agent.name === "explore" || agent.name === "planner" ? "minimal" : "low") as ThinkingLevel;
	const thinking = overrideThinkingLevel ?? dispatchDefaults.thinkingLevel ?? perAgentThinking;
	if (thinking) args.push("--thinking", thinking);
	const childTools = childToolSelection(agent.tools);
	if (childTools) args.push("--tools", childTools.join(","));
	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};
	const emitUpdate = () => {
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};
	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}
		args.push(`Task: ${task}`);
		let wasAborted = false;
		const exitCode = await new Promise<number>((resolve) => {
			const invocation = getPiInvocation(args);
			const proc = spawn(invocation.command, invocation.args, {
				cwd: defaultCwd,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let buffer = "";
			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type === "message_end" && event.message) {
					const msg = event.message as Message;
					currentResult.messages.push(msg);
					if (msg.role === "assistant") {
						currentResult.usage.turns++;
						const usage = msg.usage;
						if (usage) {
							currentResult.usage.input += usage.input || 0;
							currentResult.usage.output += usage.output || 0;
							currentResult.usage.cacheRead += usage.cacheRead || 0;
							currentResult.usage.cacheWrite += usage.cacheWrite || 0;
							currentResult.usage.cost += usage.cost?.total || 0;
							currentResult.usage.contextTokens = usage.totalTokens || 0;
						}
						if (!currentResult.model && msg.model) currentResult.model = msg.model;
						if (msg.stopReason) currentResult.stopReason = msg.stopReason;
						if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
					}
					emitUpdate();
				}
				if (event.type === "tool_result_end" && event.message) {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
				}
			};
			proc.stdout.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr.on("data", (data) => {
				currentResult.stderr += data.toString();
			});
			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);
				resolve(code ?? 0);
			});
			proc.on("error", () => {
				resolve(1);
			});
			if (signal) {
				const killProc = () => {
					wasAborted = true;
					proc.kill("SIGTERM");
					setTimeout(() => {
						if (!proc.killed) proc.kill("SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});
		currentResult.exitCode = exitCode;
		if (wasAborted) markAborted(currentResult, exitCode);
		return currentResult;
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {}
	}
}

export const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});
const ThinkingLevelSchema = StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
	description: "Thinking level for this subagent invocation. Inherits parent if omitted.",
});
export const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (omit when agentInline is present)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate. Required when dispatching; ignored when id= is set with op=." })),
	id: Type.Optional(
		Type.String({
			description:
				"Control-channel target: the id of an ALREADY-DISPATCHED background subagent, such as pueue:42. Set this with op= to talk to a running subagent instead of dispatching a new one; task= is then ignored. Leave it unset to dispatch.",
		}),
	),
	op: Type.Optional(
		Type.Enum({ read: "read", steer: "steer", followup: "followup", close: "close" } as const, {
			description:
				'Control-channel operation on the subagent named by id=. "read" (the default) reports the inbox state — pending steer and follow-up counts, whether the inbox exists, whether it is closed. "steer" delivers a mid-run correction (message= required). "followup" queues a message applied when the run ends (message= required). "close" closes the inbox so further requests are refused, without stopping the process (use bg_task action=kill for that).',
		}),
	),
	message: Type.Optional(
		Type.String({
			description:
				'The message to deliver. Required for op=steer and op=followup: for steer, the correction text delivered mid-run; for followup, the message queued and applied when the run ends. Refused for shell tasks, finished tasks, and tasks without a control inbox.',
		}),
	),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents in untrusted projects. Default: true. Ignored (always prompts) when the project is untrusted.", default: true }),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Run in background via Pueue (https://github.com/Nukesor/pueue). Default follows the agent: blocking agents (scout/explore/planner) run foreground inline; others run background so tasks survive /reload and appear in /tasks. An explicit per-call background flag always wins. Falls back to foreground with a warning if Pueue is missing.",
		}),
	),
	model: Type.Optional(Type.String({ description: "Model override like provider/model; inherits parent if omitted" })),
	thinkingLevel: Type.Optional(ThinkingLevelSchema as any),
	onCompletion: Type.Optional(
		Type.Enum({ silent: "silent", "follow-up": "follow-up" } as const, {
			description: "Wake mode: whether/how the agent wakes on completion. Two modes only: silent never wakes (chain middles with after: only — standalone silent is refused); follow-up (default) starts a follow-up turn. Default follow-up on standalone dispatches. When in doubt, omit it.",
		}),
	),
	completionInstruction: Type.Optional(
		Type.String({ description: "Instruction appended to the completion notification (e.g. 'if failed, stop research'). The notification already carries status/result/exit-code; branch inside this instruction." }),
	),
	after: Type.Optional(
		Type.String({ description: "Order after pueue ids (e.g. after:\"pueue:72, pueue:73\"). Task starts only after all deps succeed; any dep failure fails it (daemon FailedDependency, zero LLM turns). Ordered sequence: pass onCompletion silent on every link except the last (which wakes once with full ancestry). Mid-sequence context is pull-on-demand via bg_task log/status. Fan-in: N silent links + one follow-up link with after:\"pueue:a,pueue:b\" aggregates. When to use: steps that must run in order (build→test→review), sequences that must survive /reload (overnight pipeline), or aggregating N parallel results into one summary. When NOT to use: plain parallel work — native parallel subagent calls already fan out, no after: needed." }),
	),
	priority: Type.Optional(
		Type.Integer({ minimum: 0, maximum: 100, description: "Queue priority 0-100 (higher runs sooner when slots free). Default 0." }),
	),

	delay: Type.Optional(
		Type.String({ description: "One-shot delay before enqueue (pueue date expression: \"10 seconds\", \"3h\"). Task sits Stashed until the delay elapses, then runs." }),
	),
	worktree: Type.Optional(
		Type.String({ description: "Phase 1: absolute path to run the agent in (validated: must exist, be a directory inside a git repo, no symlink/.. escape; omitted means session cwd). Named/ephemeral selectors are Phase 2." }),
	),
	agentInline: Type.Optional(
		Type.Object({
			name: Type.String({ minLength: 1, description: "agent id, unique within source" }),
			description: Type.String({ minLength: 1, description: "whenToUse — shown in prompt() list for LLM discovery" }),
			prompt: Type.String({ minLength: 1, description: "systemPrompt = .md body" }),
			tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
			model: Type.Optional(Type.String({ minLength: 1, description: "provider/model; validated by resolveSubagentModel()" })),
			blocking: Type.Optional(Type.Boolean({ description: "Run inline (true) or background (false); omitted follows the default. Validated by the agent-inline.ts gate." })),
		}, { description: "Ephemeral inline agent JSON (Phase 1 catalog): validated by the agent-inline.ts gate, no agent definition file needed; params.model overrides its model." }),
	),
});

/** Whether this caller runs inline when the background queue fails. A
 * subtask caller cannot: an inline run would resume nothing and would run the
 * task in the user's own session instead of the detached child it asked for. */
function canInlineFallback(options: { sessionFile?: string; noInlineFallback?: boolean } | undefined): boolean {
	return !options?.sessionFile && !options?.noInlineFallback;
}

/** A plan refusal must not degrade to a foreground run — that would silently
 * turn a refused dispatch into an inline one. */
function refusePlan(reason: string): { background: false; refused: string } {
	return { background: false, refused: reason };
}

/** Map a failed dispatch: a plan refusal stays a refusal, anything else
 * degrades to a foreground run. */
function outcomeToFallback(outcome: { duplicateReason: string }):
	| { background: false; fallbackReason: string }
	| { background: false; refused: string } {
	return outcome.duplicateReason.startsWith("bg_task refused: ")
		? refusePlan(outcome.duplicateReason)
		: { background: false, fallbackReason: outcome.duplicateReason };
}

/** #105: the dispatched child is the runner, never a `pi --mode json -p` CLI
 * call; the runtime decides which interpreter runs it. */
function runnerCommand(args: string[], runtime: string): RunnerInvocation {
	return getRunnerInvocation(args, { runtime });
}

export async function runSingleAgentBackground(
	defaultCwd: string,
	dispatchDefaults: DispatchDefaults,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	signal: AbortSignal | undefined,
	ctx: { sessionManager: { getSessionId(): string }; ui: { notify: (m: string, l: "info" | "warning" | "error") => void } },
	overrideModel?: string,
	overrideThinkingLevel?: ThinkingLevel,
	options?: { onCompletion?: DispatchWake; completionInstruction?: string; after?: string; priority?: number; delay?: string; worktree?: string; sessionFile?: string; noInlineFallback?: boolean; runtimeOptions?: RunnerRuntimeOptions },
): Promise<
	| { background: true; taskId: string; group: string; command: string; agentSource: AgentConfig["source"] }
	| { background: false; fallbackReason: string }
	| { background: false; refused: string }
> {
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) return { background: false, fallbackReason: `Unknown agent "${agentName}"` };
	const inlineFallback = canInlineFallback(options);
	const pueueBin = getPueueBin();
	if (!pueueBin) {
		const hint = "Install Pueue from https://github.com/Nukesor/pueue, then ensure both `pueue` and `pueued` are on PATH.";
		const msg = `Pueue not found — ${hint} ${inlineFallback ? "Running foreground instead." : "Nothing was queued."}`;
		if (inlineFallback) {
			try {
				ctx.ui.notify(msg, "warning");
			} catch {}
		}
		return { background: false, fallbackReason: msg };
	}
	const effectiveModel = overrideModel ?? agent.model ?? dispatchDefaults.model;
	// #115: resolve the runner's runtime before the first side effect so a
	// host with no JS runtime refuses without an orphaned prompt file.
	const resolution = resolveRunnerRuntime(options?.runtimeOptions ?? {});
	if (!resolution.ok) {
		return refusePlan(resolution.reason);
	}
	const args: string[] = ["--mode", "json", "-p", ...subtaskSessionArgs(options?.sessionFile)];
	const perAgentThinkingBg = (agent.name === "scout" || agent.name === "explore" || agent.name === "planner" ? "minimal" : "low") as ThinkingLevel;
	const effectiveThinking = overrideThinkingLevel ?? dispatchDefaults.thinkingLevel ?? perAgentThinkingBg;
	if (effectiveModel) args.push("--model", effectiveModel);
	if (effectiveThinking) args.push("--thinking", effectiveThinking);
	const childToolsBg = childToolSelection(agent.tools);
	if (childToolsBg) args.push("--tools", childToolsBg.join(","));
	let promptFile: string | null = null;
	if (agent.systemPrompt.trim()) {
		const tmp = await writePromptToTempFilePersistent(agent.name, agent.systemPrompt);
		promptFile = tmp.filePath;
		args.push("--append-system-prompt", promptFile);
	}
	args.push(`Task: ${task}`);
	const invocation = runnerCommand(args, resolution.runtime);
	if (!invocation.ok) {
		return refusePlan(invocation.reason);
	}
	// Pi loads this extension through jiti with the host SDK aliased in
	// memory, so the host resolves `@earendil-works/*` with no node_modules
	// entry. The runner child is a separate process and inherits none of
	// that, so it needs an on-disk entry. Alias the running Pi's SDK into
	// this package's node_modules (a symlink, never a copy — see
	// runner-sdk.ts). Best-effort: when it cannot act (a dev checkout or
	// npm/Nix install already has the modules) it is a no-op, and a failure
	// only surfaces as a clear ERR_MODULE_NOT_FOUND in the child.
	//
	// Inside a managed install the failure means the child WILL die with
	// ERR_MODULE_NOT_FOUND and nothing else says why, so surface the reason
	// here. Outside one there is nothing to warn about: the modules come
	// from the dev checkout or the npm peer copy and no alias was needed.
	const sdkLinks = ensureRunnerSdkLinks();
	if (!sdkLinks.ok && process.env.PI_MANAGED_INSTALL_ROOT) {
		try {
			ctx.ui.notify(
				`Could not alias the Pi SDK for the runner child (${sdkLinks.reason ?? "unknown reason"}). The child may fail with ERR_MODULE_NOT_FOUND.`,
				"warning",
			);
		} catch {}
	}
	const shellCmd = buildPueueShellCommand(invocation.command, invocation.args);
	const sessionId = ctx.sessionManager.getSessionId();
	const groupNames = sessionGroups(sessionId);
	const group = groupNames[0]!;
	const workDir = defaultCwd;
	const taskPreview = stripTerminalEscapes(task.length > MAX_TASK_PREVIEW ? `${task.slice(0, MAX_TASK_PREVIEW)}...` : task);
	const modelForLabel = (effectiveModel || "").slice(0, 60).replace(/;/g, ",");
	const thinkingForLabel = (effectiveThinking || "").replace(/;/g, ",");
	const runners: DispatchRunners = {
		pueueAdd: (addArgs, sig) => runPueue(addArgs, sig),
		pueueStart: (id, sig) => runPueue(["start", String(id)], sig),
		pueueRemove: (id, sig) => runPueue(["remove", String(id)], sig),
		// #98: inject PI_AGENT_INBOX while the task is Stashed, before start.
		pueueEnvSet: (id, key, value, sig) => runPueue(["env", "set", String(id), key, value], sig),
		groupRun: (groupName, operation, sig) => ensureGroupAndRun(groupName, operation, sig),
		listSessionTasks: async (sid, groups, sig) => {
			try {
				const states = await Promise.all(groups.map((g) => statusSnapshot(sig, g)));
				return states.flatMap((state, i) => scopedTasks(state, "session", sid, groups[i]));
			} catch {
				return [];
			}
		},
		findDuplicate: () => undefined,
		...makeWorktreeRunners({ anchorDir: workDir, worktreeSelector: options?.worktree }),
		syncPolicy: () => {},
		markQueued: (sid, id) => markTaskQueued(sid, id, "queued"),
		noteDispatched: () => noteTaskDispatched(),
		noteDispatch: (sid, id, entry) => {
			recordRunName(sid, entry.subagentAgent);
			noteDispatch(sid, id, entry);
		},
		removeDispatch: (id) => removeDispatch(id),
		stampCreatedAt: (groupName, id) => { void stampDaemonCreatedAt(groupName, id); },
		spawnWaiter: (sid, id) => spawnCompletionWaiter(sid, id),
		catchUp: (sid) => { void catchUpTransitions(sid); },
		refreshFooter: () => requestFooterRefresh(),
	};
	let outcome: Awaited<ReturnType<typeof dispatchTask>>;
	try {
		outcome = await dispatchTask(shellCmd, sessionId, groupNames, workDir, runners, {
			sessionId,
			onCompletion: options?.onCompletion ?? "follow-up",
			worktree: options?.worktree,
			completionInstruction: options?.completionInstruction,
			after: options?.after,
			priority: options?.priority,
			delay: options?.delay,
			extra: [
				`subagent:${agentName.replace(/;/g, ",")}`,
				`task:${taskPreview.replace(/;/g, ",")}`,
				...(modelForLabel ? [`model:${modelForLabel}`] : []),
				...(thinkingForLabel ? [`thinking:${thinkingForLabel}`] : []),
			],
		}, {
			priority: options?.priority,
			duplicateReason: () => "",
			commandPreview: taskPreview,
			subagentAgent: agentName,
			controlInbox: true,
			signal,
		});
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (inlineFallback) {
			try {
				ctx.ui.notify(`Pueue add failed — ${msg}. Running foreground instead.`, "warning");
			} catch {}
		}
		return { background: false, fallbackReason: msg };
	}
	if (!outcome.ok) return outcomeToFallback(outcome);
	const numericId = outcome.numericId;
	// `after:` deps are pueue ids only; the daemon id in the receipt is the
	// join token.
	return { background: true, taskId: displayId(numericId), group, command: shellCmd, agentSource: agent.source };
}

/** CLI session flags: resume a supplied fork, else start blank. */
export function subtaskSessionArgs(sessionFile?: string): string[] {
	return sessionFile ? ["--session", sessionFile] : ["--no-session"];
}

/**
 * What session a `/subtask` child starts from:
 *
 * - `fork`: a conversation exists and its session file is on disk; branch it
 *   into a fork file the child resumes.
 * - `blank`: the session has no conversation yet, so there is nothing to
 *   carry over; the child starts empty (`--no-session`). `note` is the
 *   user-facing reason.
 * - `refused`: a conversation exists but its persisted source is missing or
 *   cannot be branched. Refused rather than blank: a blank child would
 *   silently drop the user's context.
 */
export type SubtaskSessionPlan =
	| { mode: "fork"; sessionFile: string }
	| { mode: "blank"; note: string }
	| { mode: "refused"; reason: string };

/**
 * Resolve what session the `/subtask` child starts from. Pure SessionManager,
 * so it is testable without dispatching.
 *
 * The fork is nested under `<parent-dir>/<parent-stem>/forks/` deliberately:
 * Pi's recent-session discovery (`pi -c`) scans one directory
 * non-recursively and takes the largest mtime, so a fork left beside its
 * parent would capture the user's next `pi -c` onto a child that keeps
 * appending after the parent went idle. Nesting is what keeps forks out of
 * that scanned directory; concurrent forks share the one `forks/` dir and are
 * kept apart by the unique per-fork filename `createBranchedSession` writes.
 *
 * Passing `sessionDir` is what puts the fork there: `createBranchedSession`
 * writes to `join(this.getSessionDir(), ...)`, and without it `open()` derives
 * the directory from the parent file, i.e. right beside it. The directory
 * itself is made by the `SessionManager` constructor.
 */
export function resolveSubtaskSession(parent: {
	getSessionFile(): string | undefined;
	getLeafId(): string | null;
}): SubtaskSessionPlan {
	const leafId = parent.getLeafId();
	if (!leafId) {
		return { mode: "blank", note: "this session has no conversation yet" };
	}
	const persistedFile = parent.getSessionFile();
	if (!persistedFile || !fs.existsSync(persistedFile)) {
		// A missing path or a deleted file both mean the conversation is not on
		// disk. `getSessionFile()` returns a path after a file is deleted, so
		// without the `existsSync` the SDK failure surfaces as a misleading
		// "Entry <leaf> not found" instead of the real cause. Refused, not
		// blank: the conversation existed, and a blank child would silently
		// drop the context the user asked to carry.
		return { mode: "refused", reason: "this session is not saved to disk, so there is nothing to fork." };
	}
	try {
		const forksDir = path.join(
			path.dirname(persistedFile),
			path.basename(persistedFile, ".jsonl"),
			"forks",
		);
		const source = SessionManager.open(persistedFile, forksDir);
		const sessionFile = source.createBranchedSession(leafId);
		if (!sessionFile) return { mode: "refused", reason: "could not create a forked session." };
		return { mode: "fork", sessionFile };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { mode: "refused", reason: `could not fork this session: ${message}` };
	}
}

export function registerSubtaskCommand(pi: ExtensionAPI): void {
	if (typeof pi.registerCommand !== "function") return;
	pi.registerCommand("subtask", {
		description: "Fork this conversation into a background subagent (blank start when the session has no conversation yet); its result returns here on completion",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const task = (args ?? "").trim();
			if (!task) {
				ctx.ui.notify("Usage: /subtask <task>", "warning");
				return;
			}
			const plan = resolveSubtaskSession(ctx.sessionManager);
			if (plan.mode === "refused") {
				ctx.ui.notify(`/subtask: ${plan.reason}`, "warning");
				return;
			}
			// No agent persona: the fork carries the conversation itself, and
			// omitting --tools leaves the child on this Pi's default tool set
			// rather than a narrowed one. That is what makes it a fork rather than
			// a delegate. Tool selection is not persisted in the session, so a
			// narrowed parent loadout is not inherited.
			const forkAgent: AgentConfig = {
				name: "subtask",
				description: "Forked subtask (Claude-Code-style /subtask)",
				systemPrompt: "",
				source: "inline",
				filePath: "<subtask>",
			};
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const outcome = await runSingleAgentBackground(
				ctx.cwd,
				dispatchDefaults,
				[forkAgent],
				"subtask",
				task,
				undefined,
				ctx,
				undefined,
				undefined,
				{ sessionFile: plan.mode === "fork" ? plan.sessionFile : undefined, noInlineFallback: true },
			);
			if (outcome.background) {
				ctx.ui.notify(
					plan.mode === "fork"
						? `Subtask ${outcome.taskId} forked from this conversation. Its result returns here on completion.`
						: `Subtask ${outcome.taskId} started with a blank session (${plan.note}). Its result returns here on completion.`,
					"info",
				);
			} else {
				const why = "refused" in outcome ? outcome.refused : outcome.fallbackReason;
				ctx.ui.notify(`/subtask did not start: ${why}`, "warning");
				if (plan.mode === "fork") {
					try {
						fs.rmSync(plan.sessionFile, { force: true });
					} catch {}
				}
			}
		},
	});
}

export function registerSubagent(pi: any, peerBridge?: PeerControlBridge) {
	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate to a specialized subagent with isolated context via Pueue. Blocking agents (scout/explore/planner) run inline by default; other agents run in background. An explicit per-call background flag always wins. Use this tool, not bash with pi -p, for delegated work. Model/thinkingLevel override when instructed: set model and thinkingLevel when user says \"use <provider>/<model> as <agent> with <thinking>\".",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}). Inherit mode: model/thinking omit inherits parent session model and thinking.`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
			`Background runs via Pueue (https://github.com/Nukesor/pueue) sharing bg-tasks group so tasks survive /reload but stop on /new+shutdown and appear in /tasks; falls back to foreground with a warning if Pueue is missing. Use native parallel tool calls for concurrency — chain/parallel modes removed.`,
			`When user instructs "use <provider>/<model> as <agent>", route to model param not task text (e.g. task: review ... model: provider/model thinkingLevel: level).`,
			DISPATCH_GUIDANCE,
		].join(" "),
		promptSnippet: "Delegate to a specialized subagent with isolated context via Pueue (blocking agents run inline, others background); use parallel tool calls for concurrency; model/thinkingLevel override when user instructs a model",
		promptGuidelines: [
			"Use subagent tool, not bash pi -p, for delegated work - it shares bg-tasks sessionGroups so tasks survive /reload but stop on /new+shutdown and appear in /tasks",
			"Single-mode only; use native parallel subagent calls for concurrency (chain/parallel modes removed)",
			"Execution mode: blocking agents (scout/explore/planner) run foreground inline by default; other agents run background:true via Pueue. An explicit per-call background flag always wins over the agent default; fallback warns Install Pueue from https://github.com/Nukesor/pueue if missing",
			"Model inheritance: omit model/thinkingLevel to inherit parent session model and thinking (default). When user instructs \"use <provider>/<model> as <agent> with <level>\", set model and thinkingLevel params — do not embed the model name in task text. Example: \"use provider/model as reviewer with max\" → {agent:\"reviewer\", model:\"provider/model\", thinkingLevel:\"max\", task:\"...\"}",
			"When user names a provider/model, route immediately to model param; do not run with inherited model first",
			"If the user names a model vaguely (no provider or partial id), run bash `pi --list-models <query>` first, then set params.model to the exact provider/model match; omit model to inherit when unsure",
			"Wake mode: omit onCompletion to follow up on completion (default) — do this on every standalone dispatch whose result matters to your current work. Set onCompletion silent explicitly on middle links of an ordered sequence (standalone silent is refused — long-runners that must not wake use follow-up and ignore the turn); the last follow-up link wakes once with full ancestry. A silent standalone dispatch whose result you actually needed is a caller mistake — silent dispatch always means silent, never auto-converted.",
			"Completion instruction: set completionInstruction only when the completion notification needs extra direction (e.g. 'if failed, stop research' or 'if failed, trigger agent X with ...'); the notification already carries status/result/exit-code — branch inside it.",
			"Control channel: to steer a running background subagent, set id= (the dispatched task's id, e.g. pueue:42) and op=steer with message=. op=followup queues work applied when the run ends; op=read (default) reports the inbox state; op=close closes the inbox. Only background subagents have an inbox — a foreground subagent or a shell task cannot be steered.",
			"Failure convention (docs only; pueue stays fail-fast): agents stop on failure via bare after: (daemon FailedDependency fails the gated links) — diagnose from the tail notification, then re-dispatch with pasted logs. Commands continue past failure INSIDE one task via shell (`cmd1; cmd2`, `cmd1 || true; cmd2`). Retry a flaky link with `pueue restart --in-place`.",
			CHAIN_GUIDELINE + " Aggregate recipe (parallel exploration + summary): dispatch N worker subagents in one block with background:true, onCompletion silent (chain middles — standalone silent is refused), then one follow-up summarizer with after:\"pueue:<all scout ids>\" reading their logs. No DAG, no piping — the LLM re-dispatches with logs pasted for anything dynamic. Mid-sequence context is pull-on-demand via bg_task log/status. Use after: only when order or aggregation is required; plain parallel work needs no after: at all.",
		],
		parameters: SubagentParams,
		async execute(_toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: OnUpdateCallback | undefined, ctx: any) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const makeDetails = (results: SingleResult[]): SubagentDetails => ({
				mode: "single",
				agentScope,
				projectAgentsDir: discovery.projectAgentsDir,
				results,
			});
			const inboxId = controlTargetId(params);
			if (inboxId) {
				const parsed = parseInboxOp(typeof params.op === "string" ? params.op : undefined);
				if ("error" in parsed) {
					return { content: [{ type: "text", text: parsed.error }], details: makeDetails([]), isError: true };
				}
				if ((parsed.op === "steer" || parsed.op === "followup") && !(typeof params.message === "string" && params.message.trim() !== "")) {
					return {
						content: [{ type: "text", text: `op=${parsed.op} requires a non-empty message= parameter.` }],
						details: makeDetails([]),
						isError: true,
					};
				}
				const sessionId = ctx.sessionManager.getSessionId();
				const peerSessions = peerBridge?.sessions() ?? [];
				// A live peer session is resolved BEFORE any Pueue work, so a
				// peer target stays reachable when the daemon is missing or
				// slow, and an exact session name wins over a task
				// reference that shares its stem (#221).
				const peerSession = resolvePeerSessionTarget(inboxId, peerSessions);
				if (peerSession) {
					const peerDelivery = await deliverPeerControlMessage({
						target: inboxId,
						op: parsed.op,
						message: typeof params.message === "string" ? params.message : undefined,
						participants: { tasks: [], sessions: peerSessions },
						sessionId,
						bridge: peerBridge,
					});
					if (peerDelivery.kind === "sent") {
						return {
							content: [{ type: "text", text: peerDelivery.text }],
							details: { ...makeDetails([]), ...(peerDelivery.details ?? {}) },
							...(peerDelivery.isError === true ? { isError: true } : {}),
						};
					}
					return {
						content: [{ type: "text", text: peerDelivery.kind === "refused" ? peerDelivery.text : "" }],
						details: makeDetails([]),
						isError: true,
					};
				}
				// A target that cannot name a run needs no task list: the
				// session case already ran above, and anything else is
				// unknown. Reading Pueue here made every refusal wait on the
				// daemon (#243). Agent names come from the registry AND the
				// session's dispatched-run record, not from Pueue, so they
				// recognise a run's stem even for inline agents or a
				// definition deleted after dispatch (Greptile on #247).
				const agentNames = [...new Set([
					...discoverAgents(ctx.cwd, "both").agents.map((agent) => agent.name),
					...runNamesForSession(sessionId),
				])];
				const mayNameRun = isRunReference(inboxId) || couldBeRunStem(inboxId, agentNames);
				let tasks: PueueTask[] = [];
				let tasksUnavailable = false;
				let groupName = "default";
				if (mayNameRun) {
					try {
						const groupNames = await resolveSessionGroups(sessionId, signal);
						groupName = groupNames[0] ?? groupName;
						tasks = await sessionTasks(sessionId, groupNames, signal);
					} catch {
						tasksUnavailable = true;
					}
				}
				const participants = {
					tasks,
					sessions: peerSessions,
					tasksUnavailable,
					agentNames,
				};
				const route = routePeerControlTarget(inboxId, participants);
				if (route.kind !== "subagent") {
					return {
						content: [{ type: "text", text: peerControlRefusal(inboxId, route) }],
						details: makeDetails([]),
						isError: true,
					};
				}
				const numericId = route.taskId;
				const task = tasks.find((item) => item.id === numericId);
				if (!task) {
					return {
						content: [{ type: "text", text: `Unknown task id: ${inboxId}. Use bg_task action=list to see the tasks in the ${groupName} group.` }],
						details: makeDetails([]),
						isError: true,
					};
				}
				const outcome = await runInboxAction({
					op: parsed.op,
					task,
					numericId,
					sessionId,
					message: typeof params.message === "string" ? params.message : undefined,
					controlInboxOf: (id) => inboxDelivery().blob(id)?.controlInbox,
					readLog: (id) => readSubagentLog(id),
				});
				return {
					content: [{ type: "text", text: outcome.text }],
					details: { ...makeDetails([]), task: normalizeTask(task, sessionId), ...outcome.details },
					isError: outcome.refused,
				};
			}
			if (params.op !== undefined) {
				return {
					content: [{ type: "text", text: "op= needs an id= naming a dispatched background subagent. Use bg_task action=inbox op=read to inspect one dispatched elsewhere." }],
					details: makeDetails([]),
					isError: true,
				};
			}
			if (typeof params.task !== "string" || params.task.trim() === "") {
				return { content: [{ type: "text", text: "task= is required when dispatching a subagent." }], details: makeDetails([]), isError: true };
			}
			const inlineRaw = (params as { agentInline?: unknown }).agentInline;
			if (inlineRaw !== undefined) {
				const { createAgentFromJson } = await import("./agent-inline.ts");
				const created = createAgentFromJson(inlineRaw);
				if ("error" in created) {
					return { content: [{ type: "text", text: created.error }], details: makeDetails([]), isError: true };
				}
				const shadowedProject = agents.find((a) => a.name === created.name && a.source === "project");
				agents.unshift({
					name: created.name,
					description: created.description,
					tools: created.tools,
					model: created.model,
					blocking: created.blocking,
					systemPrompt: created.systemPrompt,
					source: "inline",
					filePath: created.filePath,
				});
				if (shadowedProject) (agents[0] as unknown as Record<string, unknown>).__shadowedProject = shadowedProject;
				if (typeof params.agent === "string" && params.agent && params.agent !== created.name) {
					return { content: [{ type: "text", text: `agent "${params.agent}" does not match agentInline.name "${created.name}" — pass one or the other, or make them agree.` }], details: makeDetails([]), isError: true };
				}
				(params as { agent?: string }).agent = created.name;
			}
			if (!params.agent || !params.task) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return { content: [{ type: "text", text: `Missing agent/task. Available agents: ${available}. Or pass agentInline JSON to define an ephemeral agent.` }], details: makeDetails([]), isError: true };
			}
			const projectTrusted = ctx.isProjectTrusted();
			const gateAgent = agents.find((a) => a.name === params.agent);
			const gates = requiresConfirmation(gateAgent, {
				projectScope: agentScope === "project" || agentScope === "both",
				projectTrusted,
			});
			if (gates.project) {
				if (!ctx.hasUI) return { content: [{ type: "text", text: "Project-local agents require approval in untrusted projects. Re-run in an interactive session or mark the project as trusted." }], details: makeDetails([]), isError: true };
				const dir = discovery.projectAgentsDir ?? "(unknown)";
				const ok = await ctx.ui.confirm("Run project-local agents?", `Agents: ${params.agent}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`);
				if (!ok) return { content: [{ type: "text", text: "Canceled: project-local agents not approved." }], details: makeDetails([]) };
			}
			if (gates.inline) {
				if (!ctx.hasUI) return { content: [{ type: "text", text: "Inline agents require approval in untrusted projects. Re-run in an interactive session or mark the project as trusted." }], details: makeDetails([]), isError: true };
				const ok = await ctx.ui.confirm("Run inline agent?", `Agents: ${params.agent}\nSource: inline agent (prompt/tools supplied in this tool call)\n\nInline agents run custom prompts/tools. Only continue for trusted repositories.`);
				if (!ok) return { content: [{ type: "text", text: "Canceled: inline agent not approved." }], details: makeDetails([]) };
			}
			const inlineAgent = agents.find((a) => a.name === params.agent);
			const inlineModelRaw = inlineAgent?.source === "inline" ? inlineAgent.model?.trim() || undefined : undefined;
			const paramsModel = typeof params.model === "string" && params.model.trim()
				? params.model.trim()
				: undefined;
			// "inherit" is a display convention meaning "inherit the parent
			// session model", not a real model name. Normalize it to absent so
			// model resolution falls through to agent.model /
			// dispatchDefaults.model (session inheritance) instead of a
			// catalog lookup that fails with "Unknown model inherit".
			const rawCandidate = paramsModel ?? (typeof inlineModelRaw === "string" ? inlineModelRaw : undefined);
			const overrideModelRaw = rawCandidate === "inherit" ? undefined : rawCandidate;
			const overrideThinkingLevel = typeof params.thinkingLevel === "string" ? (params.thinkingLevel as ThinkingLevel) : undefined;
			let overrideModel = overrideModelRaw;
			if (overrideModelRaw) {
				const resolved = await resolveSubagentModel(overrideModelRaw, signal);
				if (resolved.error) {
					return { content: [{ type: "text", text: resolved.error }], details: makeDetails([]), isError: true };
				}
				if (resolved.model) overrideModel = resolved.model;
			}
			const effectiveDispatchDefaults: DispatchDefaults = overrideModel ? { ...dispatchDefaults, model: overrideModel } : dispatchDefaults;
			if (overrideThinkingLevel) effectiveDispatchDefaults.thinkingLevel = overrideThinkingLevel;
			const agent = agents.find((a) => a.name === params.agent);
			const backgroundParam = typeof params.background === "boolean" ? params.background : undefined;
			const wantsBackground = resolveExecutionMode({ blocking: agent?.blocking }, backgroundParam) === "background";
			if (!wantsBackground) {
				const refusal = guardDispatch({ params, mode: "foreground", tone: "subagent" });
				if (refusal !== undefined) {
					return { content: [{ type: "text", text: refusal }], details: makeDetails([]), isError: true };
				}
			}
			if (wantsBackground) {
				const refusal = guardDispatch({ params, mode: "background", tone: "subagent" });
				if (refusal !== undefined) {
					return { content: [{ type: "text", text: refusal }], details: makeDetails([]), isError: true };
				}
				const bg = await runSingleAgentBackground(ctx.cwd, effectiveDispatchDefaults, agents, params.agent, params.task, signal, ctx as any, overrideModel, overrideThinkingLevel, {
					onCompletion: typeof params.onCompletion === "string" ? parseCompletionMode(params.onCompletion) : undefined,
					worktree: typeof params.worktree === "string" ? params.worktree : undefined,
					completionInstruction: typeof params.completionInstruction === "string" ? params.completionInstruction : undefined,
					after: typeof params.after === "string" ? params.after : undefined,
					priority: typeof params.priority === "number" ? params.priority : undefined,
					delay: typeof params.delay === "string" ? params.delay : undefined,
				});
				if (!bg.background) {
					if ("refused" in bg) {
						return { content: [{ type: "text", text: bg.refused }], details: makeDetails([]), isError: true };
					}
					const refusal = guardDispatch({ params, mode: "foreground", tone: "subagent", fallbackReason: bg.fallbackReason });
					if (refusal !== undefined) {
						return { content: [{ type: "text", text: refusal }], details: makeDetails([]), isError: true };
					}
				}
				if (bg.background) {
					const bgResult: SingleResult = {
						agent: params.agent,
						agentSource: bg.agentSource,
						task: params.task,
						exitCode: 0,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						model: overrideModel ?? dispatchDefaults.model,
					};
					const silentNote = composeSilentNote({ silent: params.onCompletion === "silent", tool: "subagent", taskId: bg.taskId });
					return {
						content: [{ type: "text", text: `Queued ${bg.taskId} [background] in group ${bg.group}.${silentNote} Use bg_task action=status id=${bg.taskId} to inspect.` }],
						details: makeDetails([bgResult]) as any,
					};
				}
			}
			const result = await runSingleAgent(ctx.cwd, effectiveDispatchDefaults, agents, params.agent, params.task, undefined, signal, onUpdate, makeDetails, overrideModel, overrideThinkingLevel);
			// The child's tokens and cost live in the CHILD's session, so the
			// parent session never sees them. `pi.appendUsage()` is the
			// documented way to record usage the session's own messages do
			// not carry: the footer totals, the session stats and the
			// per-model breakdown count it.
			recordForegroundUsage(result.messages, {
				kind: "subagent",
				note: params.agent,
			});
			const isError = isFailedResult(result);
			if (isError) {
				const errorMsg = getResultOutput(result);
				return { content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }], details: makeDetails([result]), isError: true };
			}
			return { content: [{ type: "text", text: getFinalOutput(result.messages) || "(no output)" }], details: makeDetails([result]) };
		},
		renderCall(args: any, theme: any, context: any) {
			if (controlTargetId(args) !== undefined) {
				return new Text(renderControlCard(args, theme), 0, 0);
			}
			const scope: AgentScope = args.agentScope ?? "user";
			const agentName = args.agent || args.agentInline?.name || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			const mode = resolveCallMode(agentName, args, scope, context?.cwd);
			const bg = theme.fg("muted", mode === "inline" ? " [inline]" : " [background]");
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", agentName) + theme.fg("muted", ` [${scope}]`) + bg;
			text += `\n  ${theme.fg("dim", preview)}`;
			const inlineModelText = typeof args.agentInline?.model === "string" && args.agentInline.model ? args.agentInline.model : undefined;
			const modelText = (typeof args.model === "string" && args.model ? args.model : undefined) ?? inlineModelText ?? "inherit";
			const thinkingText = typeof args.thinkingLevel === "string" && args.thinkingLevel ? args.thinkingLevel : "inherit";
			const extraParts = [`model: ${modelText}`, `thinking: ${thinkingText}`];
			if (typeof args.onCompletion === "string" && args.onCompletion !== "follow-up") extraParts.push(`wake: ${args.onCompletion}`);
			if (typeof args.after === "string" && args.after) extraParts.push(`after: ${args.after.slice(0, 40)}`);

			if (typeof args.completionInstruction === "string" && args.completionInstruction) {
				const short = args.completionInstruction.length > 50 ? `${args.completionInstruction.slice(0, 50)}...` : args.completionInstruction;
				extraParts.push(`on-done: ${short}`);
			}
			if (args.agentScope && args.agentScope !== "user") extraParts.push(`scope: ${args.agentScope}`);
			if (args.confirmProjectAgents === false) extraParts.push(`confirm: off (trusted only)`);
			text += `\n  ${theme.fg("dim", extraParts.join(" · "))}`;
			return new Text(text, 0, 0);
		},
		renderResult(result: any, { expanded }: any, theme: any, _context: any) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const mdTheme = getMarkdownTheme();
			const r = details.results[0]!;
			const isError = isFailedResult(r);
			const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const displayItems = getDisplayItems(r.messages);
			const finalOutput = getFinalOutput(r.messages);
			if (r.messages.length === 0 && !finalOutput) {
				const queuedText = result.content[0]?.type === "text" ? result.content[0].text : "(queued)";
				return new Text(`${icon} ${theme.fg("muted", queuedText)}`, 0, 0);
			}
			if (expanded) {
				const container = new Container();
				let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				container.addChild(new Text(header, 0, 0));
				if (isError && r.errorMessage) container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
				container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
				if (displayItems.length === 0 && !finalOutput) {
					container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
				} else {
					for (const item of displayItems) {
						if (item.type === "toolCall")
							container.addChild(new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0));
					}
					if (finalOutput) {
						container.addChild(new Spacer(1));
						container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
					}
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) {
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
				}
				return container;
			}
			let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
			if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
			if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
			else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
			else {
				const limit = COLLAPSED_ITEM_COUNT;
				const toShow = displayItems.slice(-limit);
				const skipped = displayItems.length > limit ? displayItems.length - limit : 0;
				let body = "";
				if (skipped > 0) body += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = item.text.split("\n").slice(0, 3).join("\n");
						body += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						body += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				text += `\n${body.trimEnd()}`;
				if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
			}
			const usageStr = formatUsageStats(r.usage, r.model);
			if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
			return new Text(text, 0, 0);
		},
	});
}
