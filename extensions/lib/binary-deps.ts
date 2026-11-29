/**
 * The external-binary contract, as data.
 *
 * This is the single source of truth for which CLI binaries the extensions
 * need, which extensions consume them, how severe a missing one is, and how
 * to install it on a machine that has no Homebrew. `lib/doctor.ts` reads it to
 * report machine state; the deploy bootstrap reads the install recipes to
 * provision a target; `DEPENDENCIES.md` is the human view of the same facts.
 *
 * Why data and not prose: `DEPENDENCIES.md` already drifted — it told the
 * reader to `brew install pueue`, which cannot work on a target without
 * Homebrew, and it had no field for "how severely does this break when
 * missing". A prose map cannot be checked by a test; this one is.
 *
 * Severity is a property of the *extension behaviour*, not of the binary:
 *
 * - `required` — a missing binary silently disables a safety or a capability
 *   the user believes is active. `dcg` is the case that matters: `dcg-guard.ts`
 *   fails open by design, so without `dcg` the remote has no destructive-
 *   command protection at all, and nothing tells the user.
 * - `optional` — a missing binary degrades one feature and the extension says
 *   so itself (a warning at `session_start`), or the extension has an
 *   alternative path.
 * - `managed` — the binary belongs to a third-party tool that owns the
 *   extension file as well (rtk, herdr, nono, orca). Installing it is the
 *   tool's job; we only report it.
 *
 * `consumers` names the extensions that read the binary, so a missing binary
 * can be reported as "this breaks that extension" rather than "a thing is
 * absent".
 */

export type DependencySeverity = "required" | "optional" | "managed";

export type InstallMethod = "github-release" | "github-release-deb" | "none";

export interface BinaryDependency {
	/** The executable name as it appears on PATH. */
	name: string;
	/** Short label for reports. */
	label: string;
	/** Why the extensions need it, in one line. */
	purpose: string;
	/** Extensions that consume this binary. */
	consumers: string[];
	/**
	 * How badly a missing binary hurts. See the file header.
	 *
	 * `required` means the extension's protection silently stops working;
	 * `optional` means one feature degrades and the user is told;
	 * `managed` means a third-party tool owns both the binary and the
	 * extension file, so installing it here would fight that tool.
	 */
	severity: DependencySeverity;
	/**
	 * Environment variable that overrides the resolved path, matching the
	 * `resolveExecutable` contract in `lib/resolve-bin.ts`. Empty when the
	 * binary has no override.
	 */
	envVar?: string;
	/**
	 * Other executables that satisfy this dependency.
	 *
	 * Some dependencies are satisfied by more than one binary: a
	 * TypeScript runner needs EITHER node or bun, not both. `name` stays
	 * the primary; doctor and install-deps resolve the whole set, so a
	 * bun-only machine is reported PRESENT rather than absent.
	 */
	alternatives?: string[];
	/** How to install it. `none` means "not installable by us". */
	install: InstallMethod;
	/** Upstream project, for the report and for the human map. */
	source: string;
	/** Release to pin, when the install is a pinned GitHub release. */
	version?: string;
	/**
	 * Release asset per platform. The key is a platform token; the value is
	 * the release asset name. `{version}` is substituted at install time.
	 *
	 * Platform tokens are resolved in order, so a token may be a plain
	 * `<os>-<arch>` pair.
	 */
	assets?: Record<string, string>;
	/**
	 * SHA-256 per release asset name, so the download can be verified before
	 * it is executed. Keyed by the asset name without the `{version}`
	 * placeholder.
	 */
	sha256?: Record<string, string>;
	/**
	 * How the consumer finds the binary. `resolve` (the default) is
	 * `resolveExecutable`: env override, then Pi-managed bin dirs, then PATH.
	 * `path` is PATH only, for a consumer that spawns the bare name and so
	 * cannot use a binary found outside PATH - doctor must report what that
	 * consumer will actually find.
	 */
	lookup?: "resolve" | "path";
	/**
	 * What the extension does when the binary is absent. Recorded here so the
	 * doctor can say "silently inactive" instead of "missing".
	 */
	degradeMode?: string;
}

/**
 * Binaries the extensions depend on.
 *
 * `HOST_PACKAGES` in `lib/managed.ts` covers the JS side (packages Pi supplies
 * at runtime). This covers the CLI side.
 */
export const BINARY_DEPENDENCIES: readonly BinaryDependency[] = [
	{
		name: "pueue",
		label: "pueue",
		purpose: "Task scheduler daemon and CLI behind the background-task surface.",
		consumers: ["task-orchestrator/"],
		severity: "required",
		envVar: "BG_TASKS_PUEUE_BIN",
		install: "github-release",
		source: "https://github.com/Nukesor/pueue",
		version: "v4.0.4",
		assets: {
			"linux-x86_64": "pueue-x86_64-unknown-linux-musl",
			"linux-aarch64": "pueue-aarch64-unknown-linux-musl",
			"darwin-x86_64": "pueue-x86_64-apple-darwin",
			"darwin-aarch64": "pueue-aarch64-apple-darwin",
		},
		sha256: {
			"pueue-x86_64-unknown-linux-musl":
				"c1b10d7e4e62211075ddd0e1dc3e8cbfc5a43d662cb3be7402a28504e23fcb51",
			"pueue-aarch64-unknown-linux-musl":
				"759bf5100a51024997111c6913aaf3330a0cdfd893ff552dcf429ae9b5e01e09",
			"pueue-x86_64-apple-darwin":
				"c5b89a2f9f9d355b33880735a1f12a8b8d09002f95cc7d2e5f3294e313fb8540",
			"pueue-aarch64-apple-darwin":
				"7780dbd21e3a4106e88a57396d6dc2dbcbbae253c7e00d92d994902896b8cb82",
		},
		degradeMode:
			"Background tasks do not start; the task-orchestrator surface reports no backend.",
	},
	{
		name: "pueued",
		label: "pueued",
		purpose: "The pueue daemon that executes scheduled tasks.",
		consumers: ["task-orchestrator/"],
		severity: "required",
		envVar: "BG_TASKS_PUEUED_BIN",
		install: "github-release",
		source: "https://github.com/Nukesor/pueue",
		version: "v4.0.4",
		assets: {
			"linux-x86_64": "pueued-x86_64-unknown-linux-musl",
			"linux-aarch64": "pueued-aarch64-unknown-linux-musl",
			"darwin-x86_64": "pueued-x86_64-apple-darwin",
			"darwin-aarch64": "pueued-aarch64-apple-darwin",
		},
		sha256: {
			"pueued-x86_64-unknown-linux-musl":
				"5afeff6adbafb909e8d54e2caff158e6966c2adffa2c09e60fd631cc51b60390",
			"pueued-aarch64-unknown-linux-musl":
				"332c5ef74270b64aeaf04894c8c04826f3422eb7d50dbd1a8e0706d74a42f653",
			"pueued-x86_64-apple-darwin":
				"4de7c4790989198007c6c0789c56606237d0456a2ce3666b5a0b198478c06263",
			"pueued-aarch64-apple-darwin":
				"bf5a1151d70c328dd036fb6d786fba53a68d8574c12391d04db3d08b04079205",
		},
		degradeMode: "Scheduled tasks never run; the daemon is the execution half of pueue.",
	},
	{
		name: "dcg",
		label: "dcg",
		purpose: "Destructive-command guard consulted before every bash call.",
		consumers: ["dcg-guard.ts"],
		severity: "required",
		envVar: "DCG_BIN",
		install: "github-release",
		source: "https://github.com/Dicklesworthstone/destructive_command_guard",
		version: "v0.16.0",
		assets: {
			"linux-x86_64": "dcg-x86_64-unknown-linux-musl.tar.xz",
			"linux-aarch64": "dcg-aarch64-unknown-linux-musl.tar.xz",
			"darwin-x86_64": "dcg-x86_64-apple-darwin.tar.xz",
			"darwin-aarch64": "dcg-aarch64-apple-darwin.tar.xz",
		},
		sha256: {
			"dcg-x86_64-unknown-linux-musl.tar.xz":
				"e7d860eba7f99cb5d5535b00942196aae3d6ca22ec049491d74c97aab556b642",
			"dcg-aarch64-unknown-linux-musl.tar.xz":
				"0019dfc4b32d63c1392aa264aed2253c1e0c2fb09216f8e2cc269bbfb8bb49b5",
			"dcg-x86_64-apple-darwin.tar.xz":
				"f567c5fe4b3b5dbdf56c1621e5f80d7a8b4463de1cf70eb91b9b99955a623f63",
			"dcg-aarch64-apple-darwin.tar.xz":
				"06cd609b19b988d267ebfac3e6736e511ba42c7a1746f4ec2af5295a8b300fe0",
		},
		degradeMode:
			"FAIL-OPEN: the guard allows every command, so destructive commands run unguarded and nothing warns the user.",
	},
	{
		name: "node",
		label: "node or bun",
		purpose:
			"Runs the task-orchestrator runner script (a TypeScript file) for background subagents, when the pi host is not itself node or bun.",
		consumers: ["task-orchestrator/"],
		// Optional: the host's own process.execPath is used when it is
		// node or bun, which covers every normal pi install. Only a
		// compiled pi binary needs a runtime on PATH — and there the
		// dispatch refuses with an actionable message instead of failing
		// late, so a missing runtime degrades one feature rather than
		// the whole extension.
		severity: "optional",
		envVar: "",
		alternatives: ["bun"],
		install: "none",
		source: "https://nodejs.org",
		degradeMode:
			"A background subagent is refused at dispatch: install Node.js (>=22.19) or Bun and ensure one is on PATH. A foreground subagent is unaffected.",
	},
	{
		name: "rtk",
		label: "rtk",
		purpose: "Command-compression runtime; its rules live in the rtk Rust registry.",
		consumers: ["rtk.ts"],
		severity: "managed",
		envVar: "",
		install: "none",
		source: "https://github.com/rtk-ai/rtk",
		degradeMode: "The rtk extension is inactive. Regenerate it with `rtk init --agent pi`.",
	},
	{
		name: "herdr",
		label: "herdr",
		purpose: "Agent multiplexer; the extension reads the live pane state over its socket.",
		consumers: ["herdr-agent-state.ts"],
		severity: "managed",
		envVar: "",
		install: "github-release",
		source: "https://github.com/herdrdev/herdr",
		version: "v0.9.5",
		assets: {
			"linux-x86_64": "herdr-linux-x86_64",
			"linux-aarch64": "herdr-linux-aarch64",
		},
		sha256: {
			"herdr-linux-x86_64":
				"14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d",
			"herdr-linux-aarch64":
				"17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c",
		},
		degradeMode:
			"The extension is inert without HERDR_ENV=1 and HERDR_SOCKET_PATH, which only a herdr-hosted session sets.",
	},
	{
		name: "nono",
		label: "nono",
		purpose: "Security sandbox; the extension surfaces sandbox denials to the agent.",
		consumers: ["nono-sandbox.ts"],
		severity: "managed",
		envVar: "",
		install: "github-release-deb",
		source: "https://github.com/nolabs-ai/nono",
		version: "v0.81.0",
		assets: {
			"linux-x86_64": "nono-cli_0.81.0_amd64.deb",
			"linux-aarch64": "nono-cli_0.81.0_arm64.deb",
		},
		sha256: {
			"nono-cli_0.81.0_amd64.deb":
				"db6b825aab7bcdf9b9465307a70d0a5c124250d5266e6805c85dcdf486f77050",
			"nono-cli_0.81.0_arm64.deb":
				"f2456caec342c136761e72fe8db3d62f169023154dd84849f0e9324225b541f1",
		},
		degradeMode:
			"The extension only activates under NONO_CAP_FILE, which the sandbox itself sets. Installing the binary does not sandbox a session by itself.",
	},
	{
		name: "gh",
		label: "gh (GitHub CLI)",
		purpose: "Reads pull request state and resolves review threads; required by the PR merge guard.",
		consumers: ["pr-merge-guard/index.ts", "lib/pr-snapshot.ts"],
		severity: "optional",
		envVar: "PI_PR_GUARD_GH",
		// The guard spawns `gh`, so it only finds a PATH entry.
		lookup: "path",
		install: "none",
		source: "https://github.com/cli/cli",
		degradeMode:
			"Every merge is blocked because the guard cannot verify it, and one session_start warning names the missing binary.",
	},
	{
		name: "git",
		label: "git",
		purpose: "Version control; required by the repository guards.",
		consumers: [
			"git-trunk-commit-guard.ts",
			"git-branch-move-guard.ts",
			"git-repo-gates.ts",
			"dirty-repo-guard.ts",
			"ai-memory-pi.ts",
		],
		severity: "required",
		envVar: "GIT_BIN",
		install: "none",
		source: "https://github.com/git/git",
		degradeMode:
			"Guards cannot measure a diff, so they allow the action and warn once at session_start.",
	},
] as const;

/** Look up a dependency by executable name. */
export function findBinaryDependency(name: string): BinaryDependency | undefined {
	return BINARY_DEPENDENCIES.find((d) => d.name === name);
}

/**
 * Dependencies that a machine must have for the extensions to behave as the
 * user expects. `managed` entries are excluded: their binary is owned by a
 * third-party tool, so a missing one is a report, not a failure.
 */
export function requiredBinaryDependencies(): BinaryDependency[] {
	return BINARY_DEPENDENCIES.filter((d) => d.severity === "required");
}
