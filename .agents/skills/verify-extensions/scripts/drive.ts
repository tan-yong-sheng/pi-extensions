#!/usr/bin/env bun
/**
 * Drive one real Pi session with chosen extensions loaded, then print a digest
 * of what the session actually did.
 *
 * Why this exists: `bun test` proves an extension's predicates, never that the
 * extension registered in a live Pi process. `lib/bash-tool-call.ts` records the
 * failure mode — `git-trunk-commit-guard.ts` drifted to an SDK shape Pi no
 * longer had and became a permanent no-op that no unit test noticed. This script
 * closes that gap: it runs `pi` for real and reports the tool calls and refusals
 * the session produced.
 *
 * Usage (from the repo root):
 *   bun .agents/skills/verify-extensions/scripts/drive.ts \
 *     --ext sleep-guard.ts \
 *     --label sleep-guard-refusal \
 *     --prompt 'Run exactly this bash command and then report the outcome: sleep 3' \
 *     --expect 'Blocked: this command waits on a foreground `sleep`.'
 *
 * Exit codes: 0 pass (or nothing expected), 1 an expectation failed,
 * 2 usage/spawn error, 3 the run exceeded --timeout-ms.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

type Options = {
	exts: string[];
	prompt: string;
	label: string;
	cwd: string;
	env: Record<string, string>;
	expect: string[];
	expectAbsent: string[];
	timeoutMs: number;
};

function usage(message: string): never {
	console.error(`drive.ts: ${message}`);
	console.error("usage: drive.ts --ext <file> [--ext …] --label <name> --prompt <text> [--cwd <dir>] [--env K=V]… [--expect <substring>]… [--expect-absent <substring>]… [--timeout-ms N]");
	process.exit(2);
}

const HELP = [
	"drive.ts — run one real `pi` session with chosen extensions and digest what it did.",
	"",
	"usage: drive.ts --ext <file> [--ext …] --label <name> --prompt <text>",
	"                 [--cwd <dir>] [--env K=V]… [--expect <substring>]…",
	"                 [--expect-absent <substring>]… [--timeout-ms N]",
	"",
	"  --ext <file>            extension to load, repeatable; repo-relative or absolute (required)",
	"  --label <name>          evidence directory suffix (required)",
	"  --prompt <text>         the user turn (required)",
	"  --cwd <dir>             session working directory (default: repo root)",
	"  --env K=V               environment for the session, repeatable",
	"  --expect <substr>       must appear in a tool result or the final assistant text",
	"  --expect-absent <substr> must appear nowhere",
	"  --timeout-ms <n>        kill the run after this long (default 300000)",
	"",
	"exit: 0 pass, 1 an expectation failed, 2 usage/spawn error, 3 timed out",
].join("\n");

function parseArgs(argv: string[]): Options {
	if (argv.includes("--help") || argv.includes("-h")) {
		console.log(HELP);
		process.exit(0);
	}
	const opts: Options = {
		exts: [],
		prompt: "",
		label: "",
		cwd: REPO_ROOT,
		env: {},
		expect: [],
		expectAbsent: [],
		timeoutMs: 300000,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (flag === undefined) break;
		if (value === undefined) usage(`${flag} needs a value`);
		switch (flag) {
			case "--ext":
				opts.exts.push(isAbsolute(value) ? value : join(REPO_ROOT, value));
				break;
			case "--prompt":
				opts.prompt = value;
				break;
			case "--label":
				opts.label = value;
				break;
			case "--cwd":
				opts.cwd = isAbsolute(value) ? value : join(REPO_ROOT, value);
				break;
			case "--env": {
				const at = value.indexOf("=");
				if (at < 1) usage(`--env expects K=V, got ${value}`);
				opts.env[value.slice(0, at)] = value.slice(at + 1);
				break;
			}
			case "--expect":
				opts.expect.push(value);
				break;
			case "--expect-absent":
				opts.expectAbsent.push(value);
				break;
			case "--timeout-ms":
				opts.timeoutMs = Number(value);
				break;
			default:
				usage(`unknown flag ${flag}`);
		}
		i += 1;
	}
	if (opts.exts.length === 0) usage("at least one --ext is required");
	if (opts.prompt === "") usage("--prompt is required");
	if (opts.label === "") usage("--label is required");
	if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) usage("--timeout-ms must be a positive number");
	return opts;
}

/** Single-quote for `sh -c`, which is the layer `script` adds. */
function shQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function piCommand(opts: Options): string {
	const parts = ["pi", "--no-extensions", "--no-session"];
	for (const ext of opts.exts) parts.push("-e", shQuote(ext));
	parts.push("--mode", "json", "-p", shQuote(opts.prompt));
	return parts.join(" ");
}

type ToolCall = { name: string; input: unknown; result: string };

function asText(result: unknown): string {
	if (typeof result === "string") return result;
  if (result === null || typeof result !== "object") return "";
	const shaped = result as { content?: Array<{ text?: string }> };
	const blocks = shaped.content ?? [];
	return blocks
		.map((block) => (typeof block.text === "string" ? block.text : ""))
		.filter((text) => text !== "")
		.join("\n");
}

function digest(events: string): { calls: ToolCall[]; finalText: string; malformed: number } {
	const calls: ToolCall[] = [];
	const starts: Array<{ name: string; input: unknown }> = [];
	let finalText = "";
	let malformed = 0;
	for (const line of events.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) {
			if (trimmed !== "") malformed += 1;
			continue;
		}
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			malformed += 1;
			continue;
		}
		const type = event.type;
		if (type === "tool_execution_start") {
			starts.push({
				name: String(event.toolName ?? event.name ?? "?"),
				input: event.args ?? event.input ?? {},
			});
		}
		if (type === "tool_execution_end") {
			const start = starts.shift();
			calls.push({
				name: start?.name ?? String(event.toolName ?? event.name ?? "?"),
				input: start?.input ?? {},
				result: asText(event.result ?? event.content),
			});
		}
		if (type === "message_end") {
			const message = event.message as { role?: string; content?: unknown } | undefined;
			if (message?.role === "assistant") {
				const text = asText({ content: message.content });
				if (text !== "") finalText = text;
			}
		}
	}
	return { calls, finalText, malformed };
}

function truncate(value: string, limit: number): string {
	const flat = value.replaceAll(ANSI, "").trim();
	return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

function render(opts: Options, command: string, raw: string, exit: number, summary: ReturnType<typeof digest>): string {
	const lines = [
		"## run",
		`extension(s): ${opts.exts.join(", ")}`,
		`cwd: ${opts.cwd}`,
		`env: ${Object.keys(opts.env).length === 0 ? "(none)" : JSON.stringify(opts.env)}`,
		`pi: ${command}`,
		`script exit: ${exit}`,
		`non-JSON lines in this run (pty echo, including the quoted prompt): ${summary.malformed}`,
		"",
		`## tool calls (${summary.calls.length})`,
	];
	if (summary.calls.length === 0) lines.push("(none)");
	summary.calls.forEach((call, index) => {
		lines.push(`[${index + 1}] ${call.name} ${truncate(JSON.stringify(call.input), 240)}`);
		lines.push(`    -> ${truncate(call.result, 400)}`);
	});
	lines.push("", "## final assistant text", summary.finalText === "" ? "(none)" : truncate(summary.finalText, 1200), "");
	return lines.join("\n");
}

function stamp(): string {
	return new Date().toISOString().replaceAll(":", "").replace(/\..*$/, "Z");
}

const opts = parseArgs(process.argv.slice(2));
const command = piCommand(opts);
const evidenceDir = join(REPO_ROOT, ".tmp", "verify-runs", `${stamp()}-${opts.label}`);
mkdirSync(evidenceDir, { recursive: true });
writeFileSync(join(evidenceDir, "prompt.txt"), `${command}\n`);
writeFileSync(join(evidenceDir, "extensions.txt"), `${opts.exts.join("\n")}\n`);

const proc = Bun.spawn(["script", "-q", "-c", command, "/dev/null"], {
	cwd: opts.cwd,
	env: { ...process.env, ...opts.env },
	stdout: "pipe",
	stderr: "pipe",
});

let timedOut = false;
const timer = setTimeout(() => {
	timedOut = true;
	proc.kill();
}, opts.timeoutMs);

const raw = await new Response(proc.stdout).text();
const stderr = await new Response(proc.stderr).text();
const exit = await proc.exited;
clearTimeout(timer);

writeFileSync(join(evidenceDir, "events.jsonl"), raw);
if (stderr.trim() !== "") writeFileSync(join(evidenceDir, "stderr.txt"), stderr);

const summary = digest(raw);
const report = render(opts, command, raw, exit, summary);
writeFileSync(join(evidenceDir, "digest.md"), report);
console.log(report);
console.log(`evidence: ${evidenceDir}`);

if (timedOut) {
	console.error(`drive.ts: run exceeded ${opts.timeoutMs} ms and was killed`);
	process.exit(3);
}

const haystack = summary.calls.map((call) => call.result).concat([summary.finalText]).join("\n");
let failed = false;
for (const needle of opts.expect) {
	const hit = haystack.includes(needle);
	console.log(`${hit ? "PASS" : "FAIL"} expected: ${needle}`);
	failed ||= !hit;
}
for (const needle of opts.expectAbsent) {
	const hit = haystack.includes(needle);
	console.log(`${hit ? "FAIL" : "PASS"} expected absent: ${needle}`);
	failed ||= hit;
}
process.exit(failed ? 1 : 0);
