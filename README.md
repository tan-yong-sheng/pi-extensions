# Pi agent home

The repository you are reading is one operator's [Pi](https://pi.dev) agent
directory, `~/.pi/agent` — the live directory Pi reads at startup. It is
versioned in place, so the repo root *is* the running configuration root.

That makes this an unusual repository: it holds a small, deliberate slice of a
directory that is mostly local runtime state. What is tracked here is the part
worth preserving and reviewing — the extensions and the settings. Everything
else stays on the machine.

## What is tracked

Nine entries, and nothing else:

```
.gitignore        ignores local state (bun.lock, caches) this repo does not track
README.md         this file
settings.json     Pi settings: default model/provider, compaction, tools
extensions/       the extension collection (see extensions/README.md)
LESSONS.md        what recent merged work got wrong, and the rule that catches it
.agents/skills/   project-level agent skills (weekly review)
lefthook.yml      the git-hook wiring (see "The gates" below)
.opencodereview/  review rules for the open-code-review tool
dotfiles/         a mirror of selected $HOME dotfiles, configuration for other tools
```

`.opencodereview/` and `dotfiles/` are tracked too — review rules and a mirror
of selected `$HOME` dotfiles — but they are configuration for other tools rather
than part of the agent runtime.

The count is deliberate. `.gitignore` is an **allowlist** — its first rule is
`/*`, so a new top-level path is untracked until someone opts it in. The
alternative, a denylist, would have to enumerate every credential file, session
transcript, package store, and cache in a live agent directory and stay correct
forever; a single missed entry would commit a secret. The failure mode of the
allowlist is "a file is not versioned yet", which is recoverable.

If you add a directory here that should be tracked, add a `!/<name>/` rule to
`.gitignore` in the same change.

## What lives beside this repo but is not in it

`~/.pi/agent` is a working directory first. These siblings are local state or
per-machine material, and they are gitignored:

| Path | What it is |
|---|---|
| `agents/`, `prompts/`, `skills/` | Agent definitions, prompt templates, and skills. Local, unversioned — a fresh clone does not have them. |
| `bin/`, `install/`, `npm/`, `node_modules/` | Installed binaries and package stores. |
| `sessions/` | Conversation transcripts. Large, personal, never committed. |
| `cache/`, `tmp/`, `recordings/`, `worktrees/`, `.worktrees/` | Caches, scratch space, and sibling checkouts of this repository. |
| `auth.json`, `mcp-auth.json`, `peers/` | Credentials and peer state. |

Nothing in that table belongs in a commit. Do not `git add -f` into it.

## The gates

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

- **This is not a distributable pi-package** (`extensions/package.json`). Copy
  the individual files you want; do not clone the whole directory.
- **No licence is granted.** The repository is private with no `LICENSE` file,
  so default copyright applies. See [Licensing](extensions/README.md#licensing).

Files are *not* all hand-written. Several are generated by external tools and
overwritten on their next install. [`extensions/lib/managed.ts`](extensions/lib/managed.ts)
is the single source of truth for which ones; its header explains why that list
exists and what breaks when a copy of it drifts.

## Installing external binaries on your laptop

Some extensions need CLI binaries that Pi does not ship (`pueue`, `dcg`,
`gh`, …). Two install paths exist:

**Homebrew (preferred on macOS)**

```sh
brew install pueue               # task-orchestrator/
brew install dicklesworthstone/tap/dcg   # dcg-guard.ts
```

**Direct install (no Homebrew required)** — on Linux servers, CI, Docker, or
any machine without Homebrew, use the scripts in `extensions/lib/`. Run them
from the `extensions/` directory:

```sh
cd extensions
bun run install-deps      # install every required binary
bun run install-deps --dry-run   # preview first
bun run doctor            # confirm everything is present
```

If you have copied the extensions to your own Pi extensions directory
instead, run the script directly from there: `bun lib/install-deps.ts`.

Downloads are SHA-256-verified before being written, and binaries land in
`~/.local/bin/`. Full details, flags, and per-binary tables are in
**[extensions/GUIDE.md](extensions/GUIDE.md)**; the human-readable dependency
map is **[extensions/DEPENDENCIES.md](extensions/DEPENDENCIES.md)**.

## Working in this repo

- **Docs map.** `extensions/README.md` (features, install, licensing),
  `extensions/DEPENDENCIES.md` (external binaries), `extensions/CODING_STANDARDS.md`
  (style), `extensions/AGENTS.md` (agent-facing rules). Those four are tracked.
  The root `AGENTS.md` and the `agents/`, `prompts/`, and `skills/` trees are
  local-only, so a fresh clone does not contain them.
- **Checks.** Typecheck and tests live in `extensions/`. Run them from there;
  the repo root has no build of its own.
- **Continuous integration.** CircleCI runs the same two checks on every
  push: `.circleci/config.yml` installs dependencies with
  `cd extensions && bun install`, then runs `bun run typecheck` and
  `bun test`. It deliberately does not run `bun run validate`, because that
  script includes `watch-sdk`, which needs a running Pi SDK and exits non-zero
  on any drift between the pinned SDK and the code.
- **Third-party-managed files** are tracked but carry `skip-worktree`, so a
  local edit to one shows no diff. Read
  [`extensions/.agents/skills/manage-third-party-extensions/SKILL.md`](extensions/.agents/skills/manage-third-party-extensions/SKILL.md)
  before editing one, or a fix will appear to vanish.
- **Worktrees** go in the existing `.worktrees/` directory at the root of this
  repo. Placement is a fixed-precedence ladder, not a judgement call — see
  `extensions/AGENTS.md`.

## Reversibility

Ordinary git: `git checkout` a file, or `git revert` a commit. Because the
allowlist only ever adds tracked content, an accidental ignore rule is fixed by
deleting that rule — no history rewrite involved.