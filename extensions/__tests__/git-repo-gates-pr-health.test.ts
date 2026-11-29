import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import repoGates from "../git-repo-gates.ts";
import type { GhResult, GhRunner } from "../lib/pr-snapshot.ts";

// Issue #210: the push path warns (never blocks) when the pushed branch has
// an open PR with failing CI or unresolved review threads. These tests drive
// the tool_call handler end-to-end with a stubbed gh runner.

function ok(stdout = ""): GhResult {
	return { ok: true, code: 0, stdout, stderr: "" };
}

function fail(stderr = "boom"): GhResult {
	return { ok: false, code: 1, stdout: "", stderr };
}

const PR_LIST = '[{"number":42,"url":"https://github.com/o/r/pull/42"}]';

function graphql(unresolved: number, rollup: string): GhResult {
	const nodes = Array.from({ length: unresolved }, () => ({ isResolved: false }));
	return ok(JSON.stringify({
		data: {
			repository: {
				pullRequest: {
					number: 42,
					state: "OPEN",
					isDraft: false,
					mergeable: "MERGEABLE",
					mergeStateStatus: "CLEAN",
					reviewDecision: null,
					headRefOid: "abc",
					url: "https://github.com/o/r/pull/42",
					statusCheckRollup: { state: rollup },
					reviewThreads: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
				},
			},
		},
	}));
}

/** A gh runner keyed on argv shape: pr list, api graphql, everything else ok. */
function ghResponder(opts: { prList?: GhResult; graphql?: GhResult } = {}): GhRunner {
	return async (args) => {
		const cmd = args.join(" ");
		if (cmd.startsWith("pr list")) return opts.prList ?? ok(PR_LIST);
		if (cmd.startsWith("api graphql")) return opts.graphql ?? graphql(0, "SUCCESS");
		return ok("{}");
	};
}

function wire(runGh: GhRunner) {
	const handlers: ((event: unknown, ctx: ExtensionContext) => Promise<unknown>)[] = [];
	const sent: { content: string }[] = [];
	const pi = {
		on(_name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
			handlers.push(handler);
		},
		sendMessage(msg: { content: string }) {
			sent.push(msg);
		},
	} as unknown as ExtensionAPI;
	repoGates(pi, runGh);
	return { handlers, sent };
}

const dirs: string[] = [];
function cwd(): string {
	const dir = mkdtempSync(join(tmpdir(), "prhealth-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function push(command: string, runGh: GhRunner, env: Record<string, string> = {}) {
	const { handlers, sent } = wire(runGh);
	const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
	for (const [k, v] of Object.entries(env)) process.env[k] = v;
	try {
		const result = await handlers[0](
			{ toolName: "bash", input: { command } },
			{ cwd: cwd(), hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext,
		);
		return { result, sent };
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

describe("push-time PR health warning (issue #210)", () => {
	it("warns with PR number, thread count and CI state for an unhealthy PR", async () => {
		const { result, sent } = await push(
			"git push origin feature:main",
			ghResponder({ graphql: graphql(2, "FAILURE") }),
		);
		expect(result).toBeUndefined(); // advisory, never blocks
		const text = sent.map((m) => m.content).join("\n");
		expect(text).toContain("PR #42");
		expect(text).toContain("2 unresolved review threads");
		expect(text).toContain("CI is failing");
	});

	it("stays silent for a healthy PR", async () => {
		const { sent } = await push("git push origin feature:main", ghResponder());
		expect(sent.map((m) => m.content).join("\n")).not.toContain("pr-health");
	});

	it("stays silent when the branch has no open PR", async () => {
		const { sent } = await push(
			"git push origin feature:main",
			ghResponder({ prList: ok("[]") }),
		);
		expect(sent.map((m) => m.content).join("\n")).not.toContain("pr-health");
	});

	it("swallows gh failures silently", async () => {
		const { result, sent } = await push(
			"git push origin feature:main",
			ghResponder({ prList: fail("gh: not logged in") }),
		);
		expect(result).toBeUndefined();
		expect(sent.map((m) => m.content).join("\n")).not.toContain("pr-health");
	});

	it("PI_PR_HEALTH_WARN=0 disables the lookup", async () => {
		let called = false;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") called = true;
			return ok(PR_LIST);
		};
		const { sent } = await push("git push origin feature:main", runGh, { PI_PR_HEALTH_WARN: "0" });
		expect(called).toBe(false);
		expect(sent.map((m) => m.content).join("\n")).not.toContain("pr-health");
	});

	it("a command-prefix PI_PR_HEALTH_WARN=0 wins over the process env", async () => {
		let called = false;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") called = true;
			return ok(PR_LIST);
		};
		await push("PI_PR_HEALTH_WARN=0 git push origin feature:main", runGh, { PI_PR_HEALTH_WARN: "1" });
		expect(called).toBe(false);
	});

	it("looks up each (cwd, branch) at most once per command", async () => {
		let prListCalls = 0;
		const runGh: GhRunner = async (args) => {
			if (args.join(" ").startsWith("pr list")) {
				prListCalls++;
				return ok(PR_LIST);
			}
			if (args.join(" ").startsWith("api graphql")) return graphql(1, "FAILURE");
			return ok("{}");
		};
		await push("git push origin feature:main && git push origin feature:main", runGh);
		expect(prListCalls).toBe(1);
	});

	it("skips pushes whose destination is unknown", async () => {
		let called = false;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") called = true;
			return ok(PR_LIST);
		};
		await push("git push origin a:main b:dev", runGh);
		expect(called).toBe(false);
	});
});

// Issue #211: pushes whose refspec does not name the remote branch resolve
// the runtime branch (bare `git push`, `HEAD` refspec) or stay silent.
describe("runtime branch resolution (issue #211)", () => {
	function gitRepo(branch: string | null): string {
		const dir = mkdtempSync(join(tmpdir(), "prhealth-repo-"));
		dirs.push(dir);
		const git = (args: string[]) =>
			execFileSync("git", args, { cwd: dir, stdio: "pipe" });
		git(["init", "-q"]);
		git(["config", "user.email", "t@t"]);
		git(["config", "user.name", "t"]);
		git(["commit", "-q", "--allow-empty", "-m", "init"]);
		if (branch === null) git(["checkout", "-q", "--detach", "HEAD"]);
		else git(["checkout", "-q", "-b", branch]);
		return dir;
	}

	async function pushIn(dir: string, command: string, runGh: GhRunner) {
		const { handlers, sent } = wire(runGh);
		const result = await handlers[0](
			{ toolName: "bash", input: { command } },
			{ cwd: dir, hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext,
		);
		return { result, sent };
	}

	it("a bare `git push` looks up the current branch's PR", async () => {
		const dir = gitRepo("feature");
		let head: string | undefined;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") head = args[args.indexOf("--head") + 1];
			if (args.join(" ").startsWith("api graphql")) return graphql(1, "FAILURE");
			return ok(args[0] === "pr" ? PR_LIST : "{}");
		};
		const { sent } = await pushIn(dir, "git push", runGh);
		expect(head).toBe("feature");
		expect(sent.map((m) => m.content).join("\n")).toContain("PR #42");
	});

	it("`git push origin` resolves the current branch too", async () => {
		const dir = gitRepo("feature");
		let head: string | undefined;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") head = args[args.indexOf("--head") + 1];
			if (args.join(" ").startsWith("api graphql")) return graphql(0, "SUCCESS");
			return ok(args[0] === "pr" ? PR_LIST : "{}");
		};
		await pushIn(dir, "git push origin", runGh);
		expect(head).toBe("feature");
	});

	it("a `HEAD` refspec resolves the current branch", async () => {
		const dir = gitRepo("feature");
		let head: string | undefined;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") head = args[args.indexOf("--head") + 1];
			if (args.join(" ").startsWith("api graphql")) return graphql(0, "SUCCESS");
			return ok(args[0] === "pr" ? PR_LIST : "{}");
		};
		await pushIn(dir, "git push origin HEAD", runGh);
		expect(head).toBe("feature");
	});

	it("a detached HEAD resolves nothing and stays silent", async () => {
		const dir = gitRepo(null);
		let called = false;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") called = true;
			return ok(PR_LIST);
		};
		const { sent } = await pushIn(dir, "git push", runGh);
		expect(called).toBe(false);
		expect(sent.map((m) => m.content).join("\n")).not.toContain("pr-health");
	});

	it("a push outside a git repo stays silent", async () => {
		let called = false;
		const runGh: GhRunner = async (args) => {
			if (args[0] === "pr") called = true;
			return ok(PR_LIST);
		};
		await pushIn(cwd(), "git push", runGh);
		expect(called).toBe(false);
	});
});
