# Pi extensions

This repository contains a collection of extensions for [Pi](https://pi.dev),
plus the test and development tools used to maintain them.

The extensions directory is the main user-facing part. See
[`extensions/README.md`](extensions/README.md) for installation notes, dependency
requirements, and the ownership of generated third-party integrations.

## Install

```sh
pi install git:https://github.com/tan-yong-sheng/pi-extensions@main
```

Restart Pi (or run `/reload`) to load the extensions. The package's `postinstall`
attempts to download the external binaries the extensions need (`pueue`,
`pueued`, `dcg`) from their GitHub releases, SHA-256-verified, into
`~/.local/bin`. Set `PI_EXTENSIONS_SKIP_DEPS=1` to skip that step. The hook is
best-effort; run `bun run doctor` inside the installed package to confirm the
binaries are present.

If you do not have Pi yet, `install.sh` bootstraps it:

```sh
curl -fsSL https://raw.githubusercontent.com/tan-yong-sheng/pi-extensions/main/install.sh | sh
```

**Support.** Tested on Linux Mint only. Other platforms (Windows, macOS) are
untested.

## What is tracked

Sixteen top-level entries:

```
.gitignore        ignores local state and build artifacts
README.md         this file
LICENSE           MIT license
CONTRIBUTING.md   how to contribute
SECURITY.md       how to report a vulnerability
settings.json     shared Pi settings defaults
package.json      Pi package manifest and extension entry points
install.sh        one-line installer: bootstraps Pi, then `pi install git:`
extensions/       extension source, tests, documentation, and development tools
LESSONS.md        repository maintenance lessons
.agents/           project-level agent skills and contributor-quality policy
lefthook.yml      local git-hook wiring
.opencodereview/  review rules for open-code-review
.circleci/        continuous-integration configuration
path-gate.sh      shared change-selection script used by local and CI gates
.gitleaks.toml    secret-scan configuration
```

The tracked settings file contains shared package and UI defaults. Set your model,
provider, and device-specific preferences in your local Pi settings instead of
committing them here.


Safety rules live in two layers, and they are enforced at different points:

**Global extension gates** — `extensions/git-repo-gates.ts`. These run inside
Pi on `tool_call`, so they apply to **every workspace**, not just this
repository. They are the deterministic half of the repo-gate rules:

| Gate | What it does |
|---|---|
| File size | Blocks a staged file over 5,000 tokens (`ceil(bytes / 4)`). Legacy files already over the limit pass only if they did not grow more than 512 bytes; an unchanged oversized file passes silently, a grown one is blocked, and a file that was under the limit is blocked as soon as it crosses it. Renames are judged against the file's source blob. Config: `.pi/repo-gates.json` in the target repo. |
| PR size | Blocks a `git push` whose diff against the base exceeds 1,000 changed lines or 20 files; warns past 800 lines (split) or 500 lines (review target) and 16 files. Generated paths never count, and `PI_PR_SIZE_EXCEPTION="<justification>"` prefixed to the push downgrades a block to a warning. Base resolution: `PI_PR_SIZE_BASE` → `branch.<name>.piPrBase` → `origin/HEAD` → `main`/`master`. |
| Divergence | Blocks a `git push` that would conflict with the base, using `git merge-tree --write-tree` (computes the merge without touching the working tree). Warns, without blocking, when the branch is merely behind the base. |
| PR health | On `git push`, warns (never blocks) when the pushed branch has an open PR whose CI is failing or pending, or that has unresolved review threads. Advisory only: `git-repo-gates.ts` looks up the PR once per (cwd, branch) per command via `gh`; any `gh` failure or missing PR stays silent. `PI_PR_HEALTH_WARN=0` disables it, and the merge-time blocking enforcement stays with `pr-merge-guard.ts`. For pushes with no refspec the branch is resolved at runtime with `git symbolic-ref --quiet --short HEAD`; multi-refspec pushes and detached HEADs skip the check. |

The split instructions in each block message are the point: a gate that says
"too big" and stops is a nuisance, and a gate that says which responsibility to
extract is a fix. `AGENTS.md` states the same 5,000-token rule in prose; the
extension is what enforces it — and, because it is global, it enforces it in
every project, which is why these rules do not live in a per-repo hook.

**Repository hooks** — `lefthook.yml`. What remains here is genuinely
repo-specific: `betterleaks` (secret scanning, pre-commit and pre-push) and
`validate` (the build/test gate, pre-push). These run inside git, so they apply
to a commit or push whether or not an agent is driving — a property a Pi
extension cannot have, because an extension only sees commands an agent issues.

`lefthook install` writes the hooks. It is deliberately not a `prepare` script:
installing a blocking hook as a side effect of `npm install` is surprising. Run
it once from the repository root — lefthook only looks for `lefthook.yml` at the
git root.

## The extensions

`extensions/` is where the actual work is: safety guards, durable background
tasks, browser automation, perf display, and dev-time SDK checks. Start with
**[extensions/README.md](extensions/README.md)** — it is the real entry point,
covering what each extension does, which ones to copy, which are generated by
another tool and will be overwritten, and what each one needs installed.

Two notes that belong at this level:

- **This is a distributable pi-package** (`package.json`, `install.sh`). Install
  it with `pi install git:https://github.com/tan-yong-sheng/pi-extensions@main`
  (see [Install](#install)), or copy the individual files you want.
- **License.** MIT (see [LICENSE](LICENSE)). Vendored and third-party-managed
  components keep their own licenses; see
  [Licensing](extensions/README.md#licensing).

[`extensions/lib/managed.ts`](extensions/lib/managed.ts) is the single source of
truth for third-party-managed extension files; the list is currently empty, so
no tracked extension files are currently managed by third-party generators.

## Dependencies

Some extensions need CLI binaries that Pi does not ship. `postinstall` attempts
to install the required ones from their GitHub releases, SHA-256-verified, into
`~/.local/bin`:

| Binary | Source | Needed by |
|---|---|---|
| `pueue`, `pueued` | https://github.com/Nukesor/pueue | `task-orchestrator/` |
| `dcg` | https://github.com/Dicklesworthstone/destructive_command_guard | `dcg-guard.ts` |

Set `PI_EXTENSIONS_SKIP_DEPS=1` to skip the download. The full map, severities,
and manual fallback are in
**[extensions/DEPENDENCIES.md](extensions/DEPENDENCIES.md)**.

## Working in this repo

- **Docs map.** `extensions/README.md` (features, install, licensing),
  `extensions/DEPENDENCIES.md` (external binaries), `extensions/CODING_STANDARDS.md`
  (style), `extensions/AGENTS.md` (agent-facing rules). Those four are tracked.
- **Checks.** Typecheck and tests live in `extensions/`. Run them from there;
  the repository root has no build of its own.
- **Continuous integration.** CircleCI installs dependencies with
  `cd extensions && bun install`, runs `bun run typecheck` and `bun test`, and
  scans the working tree with the local secret scanner. It deliberately does not
  run `bun run validate`, because that script includes `watch-sdk`, which needs
  a running Pi SDK and exits non-zero on any drift between the pinned SDK and
  the code.
- **Worktrees** go in the existing `.worktrees/` directory at the root of this
  repo. Placement is a fixed-precedence ladder, not a judgement call — see
  `extensions/AGENTS.md`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and conventions, and
[SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

MIT. See [LICENSE](LICENSE) for the full text.

Vendored and third-party-managed components keep their own licenses:

- `extensions/queue-steer/` is a port of `@tmustier/pi-queue-steer` (MIT,
  Thomas Mustier). Attribution is retained in the file headers.
- `extensions/skill-inline-autocomplete.ts` is derived from
  `zereight/pi-skill-inline-autocomplete` and `datspike/pi-inline-slash-extension`
  (both MIT).
