/**
 * Observability gate for `gh issue create` (observe mode only).
 *
 * Warns once per target repo when `gh issue create` / `gh issue new` targets a
 * repo that has Issues enabled but no files in `.github/ISSUE_TEMPLATE/` —
 * the configuration the issue body-section policy depends on. Never blocks:
 * the historical audit found 20/21 real bug reports would have failed a hard
 * body check, so this ships warn-only by design.
 *
 * The check runs for both the `bash` tool and `!` commands the user types
 * (via `onBashCommand`). It resolves the target repo from `--repo`/`-R` or
 * `GH_REPO`, falling back to `gh repo view` in the session cwd.
 */
import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onBashCommand } from "./lib/bash-tool-call.ts";
import { splitSegments, splitTokens } from "./lib/shell-tokenize.ts";

export interface GhResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

export type GhRunner = (
	args: string[],
	cwd: string,
	env?: Record<string, string>,
) => Promise<GhResult>;

export interface GhInvocation {
	/** Tokens after `gh`, e.g. ["issue", "create", "--title", "x"]. */
	args: string[];
	/** `GH_REPO=` value assigned before the command, if any. */
	envRepo?: string;
	/** `GH_HOST=` value assigned before the command, if any. */
	envHost?: string;
}

/** Flags on `gh issue create` that consume the following token as their value. */
const CREATE_VALUE_FLAGS = new Set([
	"-a", "--assignee", "--attach", "--blocked-by", "--blocking", "-b", "--body",
	"-F", "--body-file", "-l", "--label", "-m", "--milestone", "--parent",
	"-p", "--project", "-T", "--template", "-t", "--title", "--type",
]);

function defaultRunGh(
	args: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<GhResult> {
	return new Promise((resolve) => {
		// Bare `gh` on PATH, same reason pr-body-check.ts uses it: a pinned
		// system path can be denied by the sandbox while the PATH shim works.
		execFile(
			process.env.PI_ISSUE_GATE_GH ?? "gh",
			args,
			{
				cwd,
				env: env ? { ...process.env, ...env } : process.env,
				timeout: 5000,
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout, stderr) =>
				resolve({ ok: !error, stdout: stdout ?? "", stderr: stderr ?? "" }),
		);
	});
}

function isPrefixCommand(token: string): boolean {
	const name = token.split("/").pop();
	return name === "env" || name === "command" || name === "nohup" || name === "sudo";
}

/**
 * Parse one shell segment as a `gh issue create` / `gh issue new` invocation.
 * Handles leading env assignments and prefix commands (`env`, `sudo`, ...)
 * and global flags before the `issue` subcommand. Returns null for anything
 * else, including pipelines split into separate segments by the caller.
 */
export function parseGhInvocation(segment: string): GhInvocation | null {
	const tokens = splitTokens(segment);
	let index = 0;
	let envRepo: string | undefined;
	let envHost: string | undefined;

	while (index < tokens.length) {
		const token = tokens[index];
		if (isPrefixCommand(token)) {
			index++;
			continue;
		}
		const repoAssignment = token.match(/^GH_REPO=(.+)$/);
		if (repoAssignment) {
			envRepo = repoAssignment[1];
			index++;
			continue;
		}
		const hostAssignment = token.match(/^GH_HOST=(.+)$/);
		if (hostAssignment) {
			envHost = hostAssignment[1];
			index++;
			continue;
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			index++;
			continue;
		}
		break;
	}

	if (tokens[index]?.split("/").pop() !== "gh") return null;
	const args = tokens.slice(index + 1);
	let commandIndex = 0;
	while (commandIndex < args.length) {
		const token = args[commandIndex];
		if (token === "issue") break;
		if (token === "-R" || token === "--repo") {
			commandIndex += 2;
			continue;
		}
		if (token.startsWith("-")) {
			commandIndex++;
			continue;
		}
		return null;
	}
	const sub = args[commandIndex + 1];
	if (sub !== "create" && sub !== "new") return null;
	return { args, envRepo, envHost };
}

/**
 * `GH_HOST` override for inspection calls, when the command carried a literal
 * one. `GH_HOST=gh.example gh issue create -R acme/widgets` must be resolved
 * against that host, not whatever the extension process points at.
 */
export function hostEnv(invocation: GhInvocation): Record<string, string> | undefined {
	const host = invocation.envHost;
	if (!host || host.includes("$") || host.includes("`")) return undefined;
	return /^[A-Za-z0-9_.:-]+$/.test(host) ? { GH_HOST: host } : undefined;
}

/** Normalize a repo reference (`owner/repo`, URL, or SSH form) to `owner/repo`. */
export function normalizeRepo(value: string | undefined): string | undefined {
	if (!value || value.includes("$") || value.includes("`")) return undefined;
	let path = value.trim();
	if (/^https?:\/\//i.test(path)) {
		try {
			path = new URL(path).pathname;
		} catch {
			return undefined;
		}
	}
	if (path.startsWith("git@") && path.includes(":")) path = path.slice(path.indexOf(":") + 1);
	path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
	const parts = path.split("/");
	if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part))) return undefined;
	return `${parts[0]}/${parts[1]}`;
}

/** Explicit repo target from `--repo`/`-R` flags or `GH_REPO`, if present. */
export function repoFromArgs(invocation: GhInvocation): string | undefined {
	const { args } = invocation;
	let repo = invocation.envRepo;
	for (let i = 0; i < args.length; i++) {
		const token = args[i];
		if (token === "-R" || token === "--repo") {
			repo = args[i + 1];
			i++;
			continue;
		}
		if (token.startsWith("--repo=")) {
			repo = token.slice("--repo=".length);
			continue;
		}
		if (token.startsWith("-R") && token.length > 2) {
			repo = token.slice(2);
			continue;
		}
		if (CREATE_VALUE_FLAGS.has(token)) i++;
	}
	return normalizeRepo(repo);
}

async function resolveRepo(
	invocation: GhInvocation,
	cwd: string,
	runGh: GhRunner,
): Promise<string | undefined> {
	const explicit = repoFromArgs(invocation);
	if (explicit) return explicit;
	const result = await runGh(
		["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
		cwd,
		hostEnv(invocation),
	);
	if (!result.ok) return undefined;
	return normalizeRepo(result.stdout.trim());
}

interface TemplateEntry {
	name?: string;
	type?: string;
}

function isTemplateFile(entry: TemplateEntry): boolean {
	const name = entry.name ?? "";
	return (
		entry.type === "file" &&
		/\.(md|ya?ml)$/i.test(name) &&
		name.toLowerCase() !== "config.yml"
	);
}

export interface GateDeps {
	runGh: GhRunner;
	/** Once-per-key warning sink; receives (dedupeKey, message). */
	warn: (key: string, message: string) => void;
}

/**
 * Inspect one `gh issue create` target: has_issues? templates present?
 * Returns the warning message to emit, or null when nothing should be said.
 */
export async function inspectRepo(
	repo: string,
	cwd: string,
	deps: GateDeps,
	env?: Record<string, string>,
): Promise<string | null> {
	const meta = await deps.runGh(["api", `repos/${repo}`], cwd, env);
	if (!meta.ok) {
		return `issue-template gate (observe mode): could not check whether ${repo} has Issues enabled. Creation is allowed.`;
	}
	let hasIssues: boolean | undefined;
	try {
		hasIssues = (JSON.parse(meta.stdout) as { has_issues?: boolean }).has_issues;
	} catch {
		return `issue-template gate (observe mode): could not read repository settings for ${repo}. Creation is allowed.`;
	}
	if (hasIssues === false) return null;
	if (hasIssues !== true) {
		return `issue-template gate (observe mode): could not confirm that ${repo} has Issues enabled. Creation is allowed.`;
	}

	const dir = await deps.runGh(
		["api", `repos/${repo}/contents/.github/ISSUE_TEMPLATE`],
		cwd,
		env,
	);
	if (dir.ok) {
		try {
			const entries = JSON.parse(dir.stdout) as TemplateEntry[];
			if (Array.isArray(entries) && entries.some(isTemplateFile)) return null;
		} catch {
			return `issue-template gate (observe mode): could not read issue templates for ${repo}. Creation is allowed.`;
		}
		return noTemplatesMessage(repo);
	}
	if (/404|not found/i.test(dir.stderr)) {
		const legacy = await deps.runGh(
			["api", `repos/${repo}/contents/.github/ISSUE_TEMPLATE.md`],
			cwd,
			env,
		);
		if (legacy.ok) return null;
		if (/404|not found/i.test(legacy.stderr)) return noTemplatesMessage(repo);
	}
	return `issue-template gate (observe mode): could not fetch issue templates for ${repo}. Creation is allowed.`;
}

function noTemplatesMessage(repo: string): string {
	return (
		`issue-template gate (observe mode): ${repo} has Issues enabled but no files in ` +
		`.github/ISSUE_TEMPLATE/. No body sections were checked; this issue creation is allowed.`
	);
}

/**
 * Register the gate on a Pi extension API. State (dedupe + checked sets) is
 * per-registration so tests can register fresh instances.
 */
export function registerIssueTemplateGate(
	pi: ExtensionAPI,
	deps: GateDeps,
): void {
	const warned = new Set<string>();
	const checkedRepos = new Set<string>();
	const checkedCwds = new Set<string>();
	const warn = (key: string, message: string) => {
		if (warned.has(key)) return;
		warned.add(key);
		deps.warn(key, message);
	};

	const gateDeps: GateDeps = { ...deps, warn: (key, message) => warn(key, message) };

	const checkCommand = async (
		command: string,
		cwd: string,
		ctx: ExtensionContext,
	): Promise<void> => {
		for (const segment of splitSegments(command)) {
			const invocation = parseGhInvocation(segment);
			if (!invocation) continue;

			const explicitRepo = repoFromArgs(invocation);
			// The cwd fallback resolves through `gh repo view`, which honours
			// GH_HOST, so two hosts in one directory are separate lookups.
			const env = hostEnv(invocation);
			const cwdKey = `cwd:${cwd}:${env?.GH_HOST ?? ""}`;
			if (!explicitRepo && checkedCwds.has(cwdKey)) continue;
			const repo = await resolveRepo(invocation, cwd, gateDeps.runGh);
			if (!repo) {
				checkedCwds.add(cwdKey);
				warn(
					cwdKey,
					"issue-template gate (observe mode): could not determine the target repository. Creation is allowed.",
				);
				continue;
			}
			const repoKey = env?.GH_HOST ? `${env.GH_HOST}/${repo}` : repo;
			if (checkedRepos.has(repoKey)) continue;
			checkedRepos.add(repoKey);
			const message = await inspectRepo(repo, cwd, gateDeps, env);
			if (message) warn(repoKey, message);
			void ctx;
		}
	};

	onBashCommand(pi, (command, cwd, ctx) => checkCommand(command, cwd, ctx));
}

export default function issueTemplateGate(pi: ExtensionAPI): void {
	registerIssueTemplateGate(pi, {
		runGh: defaultRunGh,
		warn: (_key, message) => {
			// The steer channel keeps the warning visible without a turn; if
			// steer is unavailable the warning simply does not appear.
			try {
				pi.sendMessage(
					{ customType: "issue-template-gate", content: message, display: true },
					{ deliverAs: "steer", triggerTurn: false },
				);
			} catch {
				// no-op: observe mode degrades silently
			}
		},
	});
}
