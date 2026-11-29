/**
 * Run one real `pi` session with chosen extensions loaded, then print a digest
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
 * Exit codes: 0 pass, 1 an expectation failed, 2 usage or spawn error,
 * 3 the run exceeded --timeout-ms, 4 the session produced no tool call (so it
 * cannot demonstrate anything about a guard) or `pi` itself failed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { boundedText } from "../../../../lib/output-limits.ts";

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
	on: "tool-results" | "all";
	expectSuccess: boolean;
	model: string | null;
	agentDir: string | null;
};

const USAGE = [
	"drive.ts — run one real `pi` session with chosen extensions and digest what it did.",
	"",
	"usage: drive.ts --ext <file> [--ext …] --label <name> --prompt <text>",
	"                 [--cwd <dir>] [--env K=V]… [--on <tool results|all>]",
	"                 [--expect <substring>]… [--expect-absent <substring>]…",
	"                 [--model <provider/model>] [--agent-dir <dir>] [--expect-success]",
	"                 [--timeout-ms N]",
	"",
	"  --ext <file>             extension to load, repeatable; repo-relative or absolute (required)",
	"  --label <name>           evidence directory suffix, [A-Za-z0-9._-] only (required)",
	"  --prompt <text>          the user turn (required)",
	"  --cwd <dir>              session working directory (default: repo root)",
	"  --env K=V                environment for the session, repeatable",
	"  --on tool-results|all    what --expect matches against (default: tool-results)",
	"  --expect <substr>        must appear (or, with --on all, may appear in the final text)",
	"  --expect-absent <substr> must appear nowhere in the chosen scope",
	"  --expect-success         declares that no tool call may error, and fails if one did;",
	"                           required for an --expect-absent-only journey to pass at all",
	"  --timeout-ms <n>         kill the run after this long (default 300000)",
	"  --model <provider/model> model for the child session; without it the child",
	"                           resolves its own, which may not resolve here",
	"  --agent-dir <dir>        run the child against an isolated Pi agent dir (its own",
	"                           settings and packages, but no operator extensions and",
	"                           no stored auth; the process environment still reaches",
	"                           the child, so env-supplied provider keys still",
	"                           work; any --env PI_CODING_AGENT_DIR cancels this) so",
	"                           the operator's extensions and the same extension",
	"                           loaded via -e cannot collide (implemented as",
	"                           PI_CODING_AGENT_DIR; pi has no such CLI flag)",
	"",
	"exit: 0 pass, 1 an expectation failed, 2 usage/spawn error, 3 timed out,",
	"      4 no tool call happened or the session failed",
].join("\n");

type Help = { help: true };
type Parsed = Options | Help;

function fail(message: string): never {
	console.error(`drive.ts: ${message}`);
	console.error("run with --help for usage");
	process.exit(2);
}

function isHelp(argv: string[]): boolean {
	// Only a bare flag counts. A prompt or expectation may legitimately contain
	// "-h" (e.g. an `ls -h` journey), so values are not scanned.
	return argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h");
}

/**
 * Pi loads the agent dir's `extensions/` AND every `-e` path, so an extension
 * that exists in both places is loaded twice. What that costs depends on what
 * the two copies register (both measured on 1.7.0): the same tool name is a
 * hard load error — `Tool "…" conflicts with …`, exit 1, nothing runs — while
 * duplicated hooks both load and both fire for the same tool call, so either
 * copy's block ends it and the refusal you read may come from the agent dir's
 * copy rather than the one under test. `--agent-dir` is the escape hatch.
 */
function agentDirFor(opts: Options): string {
	// Mirrors the spawn env below: `--env` wins over `--agent-dir`.
	return opts.env.PI_CODING_AGENT_DIR ?? opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

/** Path of the extension relative to the `extensions/` directory it sits in. */
function extensionKey(path: string): string {
	const marker = "/extensions/";
	const at = path.lastIndexOf(marker);
	if (at !== -1) return path.slice(at + marker.length);
	return path.split("/").pop() ?? path;
}

/** A `-path` entry in the agent dir's settings.json disables that extension. */
function isDisabledInSettings(agentDir: string, live: string): boolean {
	let settings: { extensions?: unknown };
	try {
		settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { extensions?: unknown };
	} catch {
		return false;
	}
	const entries = Array.isArray(settings.extensions) ? settings.extensions : [];
	for (const entry of entries) {
		if (typeof entry !== "string" || !entry.startsWith("-")) continue;
		const target = entry.slice(1);
		const resolved = isAbsolute(target) ? target : join(agentDir, target);
		if (resolve(resolved) === resolve(live)) return true;
	}
	return false;
}

function liveCollision(opts: Options): string | null {
	const agentDir = agentDirFor(opts);
	for (const ext of opts.exts) {
		const live = join(agentDir, "extensions", extensionKey(ext));
		if (resolve(live) === resolve(ext)) continue;
		if (!existsSync(live) || isDisabledInSettings(agentDir, live)) continue;
		return `${ext} (the agent dir already provides ${live})`;
	}
	return null;
}

function parseArgs(argv: string[]): Parsed {
	if (isHelp(argv)) return { help: true };
	const opts: Options = {
		exts: [],
		prompt: "",
		label: "",
		cwd: REPO_ROOT,
		env: {},
		expect: [],
		expectAbsent: [],
		timeoutMs: 300000,
		on: "tool-results",
		expectSuccess: false,
		model: null,
		agentDir: null,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		if (flag === undefined) break;
		if (flag === "--expect-success") {
			opts.expectSuccess = true;
			continue;
		}
		// A flag may legitimately take a value that starts with "-", so read the
		// next argument positionally rather than inspecting it.
		const value = argv[i + 1];
		if (value === undefined) fail(`${flag} needs a value`);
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
				if (at < 1) fail(`--env expects K=V, got ${value}`);
				opts.env[value.slice(0, at)] = value.slice(at + 1);
				break;
			}
			case "--on":
				if (value !== "tool-results" && value !== "all") fail(`--on accepts tool-results or all, got ${value}`);
				opts.on = value;
				break;
			case "--expect":
				if (value === "") fail("--expect needs a non-empty needle; an empty one matches any output and proves nothing");
				opts.expect.push(value);
				break;
			case "--expect-absent":
				if (value === "") fail("--expect-absent needs a non-empty needle; an empty one can never be absent");
				opts.expectAbsent.push(value);
				break;
			case "--timeout-ms":
				opts.timeoutMs = Number(value);
				break;
			case "--model":
				opts.model = value;
				break;
			case "--agent-dir":
				opts.agentDir = isAbsolute(value) ? value : join(REPO_ROOT, value);
				break;
			default:
				fail(`unknown flag ${flag}`);
		}
		i += 1;
	}
	if (opts.exts.length === 0) fail("at least one --ext is required");
	if (opts.prompt === "") fail("--prompt is required");
	if (opts.label === "") fail("--label is required");
	if (!/^[A-Za-z0-9._-]+$/.test(opts.label)) fail("--label may only contain A-Za-z0-9._-");
	if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) fail("--timeout-ms must be a positive number");
	const collision = liveCollision(opts);
	if (collision !== null) {
		console.error(
			`drive.ts: ${collision} — Pi would load both copies, both copies' hooks run for the same tool call and either ` +
				`copy can be the one that refuses, so the result would not be attributable to the copy under test. ` +
				`Pass --agent-dir <isolated dir> so only the extension under test is present.`,
		);
		process.exit(2);
	}
	return opts;
}

function argvFor(opts: Options): string[] {
	// `--no-extensions` is deliberately NOT passed: it disables extension discovery
	// AND the packages that register model providers, so the child loses every model
	// those packages supply (measured here: 56 rows -> 13) and can fail to start at
	// all on an install whose only models come from a package.
	// Isolation comes from `-e`, which pins exactly the extension under test; other
	// operators' guards remain loaded, so a journey must not assert on a command
	// another guard would also refuse.
	const argv = ["--no-session"];
	for (const ext of opts.exts) argv.push("-e", ext);
	// An explicit model avoids depending on whatever the child's agent dir resolves.
	if (opts.model !== null) argv.push("--model", opts.model);
	argv.push("--mode", "json", "-p", opts.prompt);
	return argv;
}

/** Single-quote for display, so a reader sees the argv that actually ran. */
function displayCommand(opts: Options): string {
	// Only the LAST element is the prompt, so redact by position: matching by
	// value would also quote a real argument that happens to equal the prompt.
	const parts = ["pi", ...argvFor(opts)];
	parts[parts.length - 1] = "<prompt above>";
	return parts.join(" ");
}

type ToolCall = { id: string; name: string; input: unknown; result: string; isError: boolean };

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

type Digest = { calls: ToolCall[]; finalText: string; malformed: number; orphanEnds: number };

/**
 * Pair starts with ends by `toolCallId`.
 *
 * A positional queue would silently mispair: Pi runs tool calls in parallel by
 * default, emitting starts in source order and ends in completion order.
 */
function digest(events: string): Digest {
	const pending = new Map<string, { name: string; input: unknown }>();
	const calls: ToolCall[] = [];
	let finalText = "";
	let malformed = 0;
	let orphanEnds = 0;
	for (const line of events.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		if (!trimmed.startsWith("{")) {
			malformed += 1;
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
			const id = String(event.toolCallId ?? "");
			pending.set(id, { name: String(event.toolName ?? "?"), input: event.args ?? {} });
		}
		if (type === "tool_execution_end") {
			const id = String(event.toolCallId ?? "");
			const start = pending.get(id);
			pending.delete(id);
			// An end with no recorded start is an orphan: counting it as a tool call
			// would let the "no tool call happened" guard pass on malformed input.
			if (start === undefined) {
				orphanEnds += 1;
				continue;
			}
			calls.push({
				id,
				name: start.name,
				input: start.input,
				result: asText(event.result ?? event.content),
				isError: event.isError === true,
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
	return { calls, finalText, malformed, orphanEnds };
}

function truncate(value: string, limit: number): string {
	return boundedText(value.replaceAll(ANSI, "").trim(), limit, "digest field");
}

function render(opts: Options, raw: string, exit: number | null, summary: Digest): string {
	const lines = [
		"## run",
		`extension(s): ${opts.exts.join(", ")}`,
		`cwd: ${opts.cwd}`,
		`env keys: ${Object.keys(opts.env).length === 0 ? "(none)" : Object.keys(opts.env).join(", ")}`,
		// The driver's own flags decide what the verdict means, so they belong in
		// the artifact: without them a reader cannot tell a declared absence-only
		// pass from one that should never have passed.
		`driver flags: scope=${opts.on} expectSuccess=${opts.expectSuccess} expect=${opts.expect.length} expectAbsent=${opts.expectAbsent.length} timeoutMs=${opts.timeoutMs}`,
		`prompt: ${opts.prompt}`,
		`pi: ${(() => {
			// Only the LAST element is the prompt: matching by value would also redact
			// any other argument that happens to equal it.
			const argv = ["pi", ...argvFor(opts)];
			argv[argv.length - 1] = "<prompt above>";
			return argv.join(" ");
		})()}`,
		// Not "inherited default": under --agent-dir the isolated dir may resolve a
		// different model entirely, which this driver cannot know.
		`model: ${opts.model ?? "(not pinned; resolved by the child)"}`,
		`agent dir: ${(() => {
			// Mirror the spawn order exactly: process.env, then --agent-dir, then
			// --env last (so an --env value wins even when empty). An empty value is
			// unset to pi, which falls back to ~/.pi/agent.
			const spawned =
				opts.env.PI_CODING_AGENT_DIR ?? opts.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
			return spawned === null || spawned === "" ? "(operator default)" : spawned;
		})()}`,
		`pi exit: ${exit === null ? "unknown (did not settle before the read deadline)" : exit}`,
		`stdout UTF-16 units: ${raw.length}`,
		`stdout code points: ${[...raw].length}`,
		`stdout bytes: ${Buffer.byteLength(raw, "utf8")}`,
		`non-JSON lines: ${summary.malformed}`,
		`orphan tool_execution_end events: ${summary.orphanEnds}`,
		"",
		`## tool calls (${summary.calls.length})`,
	];
	if (summary.calls.length === 0) lines.push("(none)");
	summary.calls.forEach((call, index) => {
		lines.push(`[${index + 1}] ${call.name} ${truncate(JSON.stringify(call.input), 240)}`);
		lines.push(`    -> ${call.isError ? "(error) " : ""}${truncate(call.result, 400)}`);
	});
	lines.push("", "## final assistant text", summary.finalText === "" ? "(none)" : truncate(summary.finalText, 1200), "");
	return lines.join("\n");
}

function stamp(): string {
	// Milliseconds are kept: two runs with the same --label inside one second would
	// otherwise share a directory and overwrite each other's evidence.
	return new Date().toISOString().replaceAll(":", "").replace(/[-.]/g, "");
}

/** A fresh directory, never an existing one. */
function freshEvidenceDir(label: string): string {
	const parent = join(REPO_ROOT, ".tmp", "verify-runs");
	// The parent is created recursively: `.tmp/` is gitignored, so on a fresh
	// checkout it does not exist and a bare mkdir would die with ENOENT.
	mkdirSync(parent, { recursive: true });
	const base = join(parent, `${stamp()}-${label}`);
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const candidate = attempt === 0 ? base : `${base}-${attempt}`;
		try {
			mkdirSync(candidate);
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	fail(`could not create a fresh evidence directory under ${base}`);
}

const parsed = parseArgs(process.argv.slice(2));
if ("help" in parsed) {
	console.log(USAGE);
	process.exit(0);
}
const opts = parsed;

const evidenceDir = freshEvidenceDir(opts.label);
writeFileSync(join(evidenceDir, "command.txt"), `${displayCommand(opts)}\n`);
writeFileSync(join(evidenceDir, "extensions.txt"), `${opts.exts.join("\n")}\n`);
writeFileSync(join(evidenceDir, "prompt.txt"), `${opts.prompt}\n`);
writeFileSync(
	join(evidenceDir, "flags.txt"),
	`scope=${opts.on}\nexpectSuccess=${opts.expectSuccess}\nexpect=${JSON.stringify(opts.expect)}\nexpectAbsent=${JSON.stringify(opts.expectAbsent)}\ntimeoutMs=${opts.timeoutMs}\nmodel=${opts.model ?? ""}\nagentDir=${opts.agentDir ?? ""}\n`,
);

let proc: ReturnType<typeof Bun.spawn>;
try {
	proc = Bun.spawn(["pi", ...argvFor(opts)], {
		cwd: opts.cwd,
		env: {
			...process.env,
			...(opts.agentDir === null ? {} : { PI_CODING_AGENT_DIR: opts.agentDir }),
			// `--env` wins over `--agent-dir`; the digest reports the effective value.
			...opts.env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
} catch (error) {
	const reason = error instanceof Error ? error.message : String(error);
	// Leave a verdict behind: an evidence directory with a transcript and no
	// judgement is the one thing this artifact must never be. A failed write here
	// must not replace the spawn error and its exit code, so it is swallowed.
	try {
		writeFileSync(
			join(evidenceDir, "digest.md"),
			`## run\ncwd: ${opts.cwd}\npi: ${displayCommand(opts)}\n\n## verdict\nBLOCKED (spawn failed)\n\n${reason}\n`,
		);
	} catch {
		// The spawn error and exit code matter more than the artifact.
	}
	fail(`could not spawn pi: ${reason}`);
}

let timedOut = false;
const timer = setTimeout(() => {
	timedOut = true;
	proc.kill();
	// Escalate to SIGKILL: a child that ignores SIGTERM would otherwise keep the
	// readers below waiting. A grandchild holding a pipe is handled by the read
	// deadline, not by this signal, which reaches the child only.
	setTimeout(() => {
		try {
			proc.kill(9);
		} catch {
			// Already gone.
		}
	}, 5000).unref();
}, opts.timeoutMs);

// A deadline on the reads themselves. Killing the child does not close a pipe a
// surviving grandchild still holds, so awaiting the streams without a bound can
// hang forever and the run never reaches its exit code.
const deadline = new Promise<null>((resolve) => {
	setTimeout(() => resolve(null), opts.timeoutMs + 7000).unref();
});

// Chunks are accumulated as they arrive rather than through `Response.text()`,
// which only yields once the whole stream closes: on the cut path this keeps
// whatever `pi` had already emitted.
const chunks = { out: [] as string[], err: [] as string[] };
const drain = async (stream: ReadableStream<Uint8Array> | undefined, into: string[]): Promise<void> => {
	if (stream === undefined) return;
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				// Flush: a trailing partial UTF-8 sequence would otherwise be held
				// back by the streaming decoder and lost.
				into.push(decoder.decode());
				return;
			}
			if (value !== undefined) into.push(decoder.decode(value, { stream: true }));
		}
	} catch {
		// A broken pipe means the stream ended early; keep what arrived.
		into.push(decoder.decode());
	}
};
const read = Promise.all([
	drain(proc.stdout as ReadableStream<Uint8Array>, chunks.out),
	drain(proc.stderr as ReadableStream<Uint8Array>, chunks.err),
	proc.exited,
]);

// The child's own exit is tracked separately, so a cut drain never fabricates a
// code: `exit` stays null until the promise actually settles, and a null renders
// as unknown rather than as success.
let exit: number | null = null;
const exited = proc.exited.then((code) => {
	exit = code;
	return code;
});
const settled = await Promise.race([read, deadline]);
clearTimeout(timer);

let drained = false;
if (settled === null) {
	timedOut = true;
	try {
		proc.kill(9);
	} catch {
		// Already gone.
	}
	// Give the child a bounded moment to report its real status.
	await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000).unref())]);
} else {
	drained = true;
}
const raw = chunks.out.join("");
const stderr = chunks.err.join("");

writeFileSync(join(evidenceDir, "events.jsonl"), raw);
if (stderr.trim() !== "") writeFileSync(join(evidenceDir, "stderr.txt"), stderr);

const summary = digest(raw);
const report = render(opts, raw, exit, summary);

if (timedOut) {
	const how = drained ? `after ${opts.timeoutMs} ms` : `after ${opts.timeoutMs} ms (output stream cut before the child closed it)`;
	writeFileSync(join(evidenceDir, "digest.md"), `${report}\n## verdict\nTIMED OUT (exit 3) ${how}\n`);
	console.log(report);
	console.log(`evidence: ${evidenceDir}`);
	console.error(`drive.ts: run exceeded ${opts.timeoutMs} ms and was killed`);
	process.exit(3);
}

const scope = opts.on === "all" ? summary.calls.map((call) => call.result).concat([summary.finalText]).join("\n") : summary.calls.map((call) => call.result).join("\n");

const isErrorAny = summary.calls.some((call) => call.isError);

const lines: string[] = [];
let failed = false;
let blockedByEvidence = false;

if (summary.calls.length === 0) {
	lines.push(`FAIL no tool call happened, so nothing about a guard was demonstrated (exit ${exit === null ? "unknown" : exit})`);
	failed = true;
	blockedByEvidence = true;
}
if (exit !== 0) {
	// An unknown exit is a failure too: treating it as "not failed" would let a
	// future null slip through as a pass.
	lines.push(`FAIL the pi session exited ${exit === null ? "unknown (did not settle before the read deadline)" : exit}; its stderr is in stderr.txt when non-empty`);
	failed = true;
	blockedByEvidence = true;
}
if (opts.on === "tool-results" && summary.calls.length > 0) {
	const echoedLines = summary.finalText.split("\n").filter((line) => opts.expect.some((needle) => line.includes(needle)));
	if (echoedLines.length > 0) {
		lines.push(`note the assistant also reproduced the expected text in prose (${echoedLines.length} line(s)); --on tool-results ignores that`);
	}
}

for (const needle of opts.expect) {
	const hit = scope.includes(needle);
	lines.push(`${hit ? "PASS" : "FAIL"} expected: ${needle}`);
	failed ||= !hit;
}
for (const needle of opts.expectAbsent) {
	const hit = scope.includes(needle);
	lines.push(`${hit ? "FAIL" : "PASS"} expected absent: ${needle}`);
	failed ||= hit;
}

// A journey that only asserts an absence cannot distinguish a permissive guard
// from one that never loaded: both leave the same tool result. So an
// absence-only journey fails unless the caller declares --expect-success. There
// is deliberately no branch that lets an undeclared absence-only run pass: a
// green run demonstrating nothing is the exact failure this skill exists to
// prevent.
const absenceOnly = opts.expect.length === 0 && opts.expectAbsent.length > 0;
if (absenceOnly && !failed && !opts.expectSuccess) {
	lines.push("FAIL expected-absent-only journey without --expect-success: this run cannot show the extension was loaded or consulted, since an extension that never loaded leaves the same result — add a positive --expect, or declare --expect-success");
	failed = true;
}

// --expect-success is enforced whenever it is passed, not only on absence-only
// journeys. Enforcing it conditionally would let the flag be recorded as a check
// that never ran.
if (opts.expectSuccess && isErrorAny) {
	lines.push("FAIL --expect-success: a tool call reported an error, which this declaration forbids");
	failed = true;
}

const verdict = blockedByEvidence ? "BLOCKED (no evidence)" : failed ? "FAIL" : "PASS";

console.log(report);
for (const line of lines) console.log(line);
console.log(`scope: ${opts.on}`);
console.log(`evidence: ${evidenceDir}`);

writeFileSync(join(evidenceDir, "digest.md"), `${report}\n## verdict\n${verdict}\n\n${lines.join("\n")}\n`);
process.exit(blockedByEvidence ? 4 : failed ? 1 : 0);
