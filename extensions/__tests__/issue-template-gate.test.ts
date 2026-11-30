import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	inspectRepo,
	normalizeRepo,
	parseGhInvocation,
	registerIssueTemplateGate,
	repoFromArgs,
	type GhResult,
	type GhRunner,
} from "../issue-template-gate.ts";

function fakePi() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(name, fn);
		},
	};
	return { handlers, pi: pi as unknown as ExtensionAPI };
}

const CTX = { cwd: "/repo" };
const NOOP_WARN = () => {};

/** Stub gh that answers `api repos/...` calls from a lookup table. */
function ghStub(routes: Record<string, GhResult>): {
	runGh: GhRunner;
	calls: string[][];
	envs: (Record<string, string> | undefined)[];
} {
	const calls: string[][] = [];
	const envs: (Record<string, string> | undefined)[] = [];
	// Longest prefix first so `api repos/x` doesn't shadow `api repos/x/contents/...`.
	const routesSorted = Object.entries(routes).sort((a, b) => b[0].length - a[0].length);
	const runGh: GhRunner = async (args, _cwd, env) => {
		calls.push(args);
		envs.push(env);
		const key = args.join(" ");
		for (const [prefix, result] of routesSorted) {
			if (key.startsWith(prefix)) return result;
		}
		return { ok: false, stdout: "", stderr: `no route: ${key}` };
	};
	return { runGh, calls, envs };
}

const okJson = (value: unknown): GhResult => ({
	ok: true,
	stdout: JSON.stringify(value),
	stderr: "",
});
const notFound: GhResult = { ok: false, stdout: "", stderr: "HTTP 404: Not Found" };

describe("parseGhInvocation", () => {
	it("matches gh issue create and gh issue new", () => {
		expect(parseGhInvocation("gh issue create --title x")).not.toBeNull();
		expect(parseGhInvocation("gh issue new --title x")).not.toBeNull();
	});

	it("matches across prefixes, env assignments, and global flags", () => {		expect(parseGhInvocation("sudo env FOO=1 gh issue create -t x")).not.toBeNull();
		expect(parseGhInvocation("GH_REPO=acme/widgets gh issue create -t x")?.envRepo).toBe(
			"acme/widgets",
		);
		expect(parseGhInvocation("gh -R acme/widgets issue create -t x")).not.toBeNull();
	});

	it("rejects other gh commands and non-gh commands", () => {
		expect(parseGhInvocation("gh pr create --fill")).toBeNull();
		expect(parseGhInvocation("gh issue view 12")).toBeNull();
		expect(parseGhInvocation("git commit -m x")).toBeNull();
		expect(parseGhInvocation("echo gh issue create")).toBeNull();
	});
});

describe("normalizeRepo / repoFromArgs", () => {
	it("normalizes owner/repo, URL, and SSH forms", () => {
		expect(normalizeRepo("acme/widgets")).toBe("acme/widgets");
		expect(normalizeRepo("https://github.com/acme/widgets")).toBe("acme/widgets");
		expect(normalizeRepo("https://github.com/acme/widgets.git")).toBe("acme/widgets");
		expect(normalizeRepo("git@github.com:acme/widgets.git")).toBe("acme/widgets");
	});

	it("rejects non-repo strings", () => {
		expect(normalizeRepo("acme")).toBeUndefined();
		expect(normalizeRepo("a/b/c")).toBeUndefined();
		expect(normalizeRepo("$(whoami)/x")).toBeUndefined();
	});

	it("reads -R, --repo, --repo=, and -Rvalue without eating flag values", () => {
		const inv = (s: string) => {
			const parsed = parseGhInvocation(s);
			expect(parsed).not.toBeNull();
			return repoFromArgs(parsed!);
		};
		expect(inv("gh issue create -R acme/widgets -t x")).toBe("acme/widgets");
		expect(inv("gh issue create --repo acme/widgets -t x")).toBe("acme/widgets");
		expect(inv("gh issue create --repo=acme/widgets -t x")).toBe("acme/widgets");
		expect(inv("gh issue create -Racme/widgets -t x")).toBe("acme/widgets");
		// `--title` consumes its value; "-R" inside a value must not win.
		expect(inv("gh issue create --title -R -t real -R acme/widgets")).toBe("acme/widgets");
	});

	it("prefers GH_REPO when no explicit flag is given", () => {
		const parsed = parseGhInvocation("GH_REPO=acme/widgets gh issue create -t x");
		expect(repoFromArgs(parsed!)).toBe("acme/widgets");
	});
});

describe("inspectRepo", () => {
	const repo = "acme/widgets";
	const issuesEnabled: Record<string, GhResult> = {
		"api repos/acme/widgets": okJson({ has_issues: true }),
	};

	it("returns null when issues are disabled", async () => {
		const { runGh } = ghStub({ "api repos/acme/widgets": okJson({ has_issues: false }) });
		expect(await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN })).toBeNull();
	});

	it("returns null when a template file exists", async () => {
		const { runGh } = ghStub({
			...issuesEnabled,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": okJson([
				{ name: "bug_report.yml", type: "file" },
				{ name: "config.yml", type: "file" },
			]),
		});
		expect(await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN })).toBeNull();
	});

	it("warns when the template dir is empty of real templates", async () => {
		const { runGh } = ghStub({
			...issuesEnabled,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": okJson([
				{ name: "config.yml", type: "file" },
			]),
		});
		const message = await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN });
		expect(message).toContain("no files in .github/ISSUE_TEMPLATE/");
	});

	it("warns when the dir 404s and the legacy single file also 404s", async () => {
		const { runGh } = ghStub({
			...issuesEnabled,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": notFound,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE.md": notFound,
		});
		expect(await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN })).toContain(
			"no files in .github/ISSUE_TEMPLATE/",
		);
	});

	it("accepts the legacy single-file template", async () => {
		const { runGh } = ghStub({
			...issuesEnabled,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": notFound,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE.md": okJson({ name: "ISSUE_TEMPLATE.md" }),
		});
		expect(await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN })).toBeNull();
	});

	it("warns (never blocks) when the fetch fails", async () => {
		const { runGh } = ghStub({
			"api repos/acme/widgets": { ok: false, stdout: "", stderr: "HTTP 500" },
		});
		const message = await inspectRepo(repo, "/repo", { runGh, warn: NOOP_WARN });
		expect(message).toContain("could not check");
		expect(message).toContain("allowed");
	});
});

describe("registerIssueTemplateGate", () => {
	const bashCall = (command: string) => ({
		toolCallId: "c1",
		toolName: "bash",
		input: { command },
	});

	it("warns once per repo across tool_call and user_bash", async () => {
		const { handlers, pi } = fakePi();
		const warnings: string[] = [];
		const { runGh } = ghStub({
			"api repos/acme/widgets": okJson({ has_issues: true }),
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": notFound,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE.md": notFound,
		});
		registerIssueTemplateGate(pi, { runGh, warn: (_k, m) => warnings.push(m) });

		const toolCall = handlers.get("tool_call")!;
		const userBash = handlers.get("user_bash")!;
		await toolCall(bashCall("gh issue create -R acme/widgets -t x --body y"), CTX);
		await userBash({ command: "gh issue new -R acme/widgets -t y --body z" }, CTX);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("acme/widgets");
	});

	it("falls back to gh repo view in cwd when no -R is given", async () => {
		const { handlers, pi } = fakePi();
		const warnings: string[] = [];
		const calls: string[][] = [];
		// repo view prints the bare name via --jq; stub returns it directly.
		const runGh2: GhRunner = async (args, cwd) => {
			calls.push(args);
			if (args[0] === "repo" && args[1] === "view")
				return { ok: true, stdout: "acme/widgets\n", stderr: "" };
			return ghStub({
				"api repos/acme/widgets": okJson({ has_issues: true }),
				"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": notFound,
				"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE.md": notFound,
			}).runGh(args, cwd);
		};
		registerIssueTemplateGate(pi, { runGh: runGh2, warn: (_k, m) => warnings.push(m) });
		await handlers.get("tool_call")!(bashCall("gh issue create -t x --body y"), CTX);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("acme/widgets");
	});

	it("ignores non-issue-create commands entirely", async () => {
		const { handlers, pi } = fakePi();
		const warnings: string[] = [];
		const { runGh, calls } = ghStub({});
		registerIssueTemplateGate(pi, { runGh, warn: (_k, m) => warnings.push(m) });
		await handlers.get("tool_call")!(bashCall("gh pr create --fill"), CTX);
		await handlers.get("tool_call")!(bashCall("git push origin main"), CTX);
		expect(calls).toHaveLength(0);
		expect(warnings).toHaveLength(0);
	});

	it("applies an inline GH_HOST to every inspection call", async () => {
		const { handlers, pi } = fakePi();
		const warnings: string[] = [];
		const { runGh, envs } = ghStub({
			"api repos/acme/widgets": okJson({ has_issues: true }),
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE": notFound,
			"api repos/acme/widgets/contents/.github/ISSUE_TEMPLATE.md": notFound,
		});
		registerIssueTemplateGate(pi, { runGh, warn: (_k, m) => warnings.push(m) });

		await handlers
			.get("tool_call")!
			(
				bashCall("GH_HOST=gh.example.com gh issue create -R acme/widgets -t x --body y"),
				CTX,
			);
		expect(envs.length).toBeGreaterThan(0);
		for (const env of envs) expect(env).toEqual({ GH_HOST: "gh.example.com" });
		expect(warnings).toHaveLength(1);
	});

	it("does not leak an expandable GH_HOST value into the environment", async () => {
		const { handlers, pi } = fakePi();
		const { runGh, envs } = ghStub({
			"api repos/acme/widgets": okJson({ has_issues: false }),
		});
		registerIssueTemplateGate(pi, { runGh, warn: NOOP_WARN });
		await handlers
			.get("tool_call")!
			(bashCall("GH_HOST=$SOME_HOST gh issue create -R acme/widgets -t x --body y"), CTX);
		for (const env of envs) expect(env).toBeUndefined();
	});

	it("keeps the cwd fallback lookup per GH_HOST", async () => {
		const { handlers, pi } = fakePi();
		const warnings: string[] = [];
		const calls: string[][] = [];
		// repo view fails on both hosts: the cwd fallback must still run once
		// per host instead of deduping on cwd alone.
		const runGh: GhRunner = async (args) => {
			calls.push(args);
			return { ok: false, stdout: "", stderr: "HTTP 403" };
		};
		registerIssueTemplateGate(pi, { runGh, warn: (_k, m) => warnings.push(m) });

		await handlers
			.get("tool_call")!
			(bashCall("GH_HOST=a.example.com gh issue create -t x --body y"), CTX);
		await handlers
			.get("tool_call")!
			(bashCall("GH_HOST=b.example.com gh issue create -t x --body y"), CTX);
		await handlers
			.get("tool_call")!
			(bashCall("GH_HOST=a.example.com gh issue create -t x --body y"), CTX);

		expect(calls).toHaveLength(2);
		expect(warnings).toHaveLength(2);
	});
});
