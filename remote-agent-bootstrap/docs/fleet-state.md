# Fleet State

> **Sanitized.** Hostnames, tailnet IPs and public IPs in this file are
> placeholders. The operator's real fleet topology is maintained locally and is
> not tracked in this repository.

Measured on 2026-11-09 via the hub (`herdr` pane `<herdr-pane>`, the only context that can
read `~/.ssh/config`, `~/.config/magpie` and the library bundle — the Pi agent
sandbox denies those paths).

## Hosts

| SSH alias | Hostname | User | Tailscale state |
|---|---|---|---|
| `target-vm` | `target-vm` | `<user>` | installed, logged in via auth key |
| `cloud-vm-c` | `203.0.113.10` | ubuntu | logged in, `100.64.0.30` |
| `cloud-vm-a` | `203.0.113.20` | ubuntu | logged in, `100.64.0.40` |
| `cloud-vm-b` | `203.0.113.30` | ubuntu | **logged out** |
| `laptop-vm` | `100.64.0.50` | laptop-vm | logged in, `100.64.0.50` |

## State on 2026-11-09

> Superseded in part: ADR-013 re-measured agent routing on `target-vm` on
> 2026-11-10 and found **1 of 7** agents actually usable, because the
> `EXACT MATCH` below counted configs that were written but pointed at models
> the hub cannot serve. Treat the routing and library columns as a historical
> snapshot; re-run `./main.sh --dry-run` for current state.

| Target | Tailscale | T3 Code | Magpie | Provider `hub` | Agent routing | Library | Pi Agent |
|---|---|---|---|---|---|---|---|
| `target-vm` | 1.104.5, logged in | CLI 0.1.7 (daemon) | 0.1.3399 | MATCHED | EXACT MATCH | EXACT MATCH (195sk, 12mcp, 6sa) | 1.5.0 (bun) |
| `cloud-vm-a` | installed, logged in | not installed | not installed | — | — | — | not installed |
| `cloud-vm-c` | installed, daemon not running | not installed | not installed | — | — | — | not installed |
| `cloud-vm-b` | installed, logged out | not installed | not installed | — | — | — | not installed |
| `laptop-vm` | installed, logged in | GUI `/usr/bin/t3code` | 0.1.3371 | MATCHED | MODIFIED | DIFFERENT (195sk, 13mcp, 6sa) | — |

## Deployment history

- **`cloud-vm-a`**: Fully deployed on 2026-11-09, then **reverted** the same day
  via `uninstall-vm.sh --all`. T3 Code CLI, Magpie CLI, provider, agent configs,
  library, and RTK hooks were all removed. Tailscale remains intact. Machine is
  clean and ready for future use.
- **`target-vm`**: Fully deployed on 2026-11-09 via `./main.sh --deploy`.
  Tailscale installed and authenticated with `TAILSCALE_AUTH_KEY`. T3 Code CLI
  0.1.7 installed with user service. Magpie 0.1.3399 installed with web daemon.
  Provider `hub` configured and tested (all 4 API surfaces pass). Agent routing
  replayed. Library synced (195 skills, 12 MCP, 6 subagents, 3 instructions).
  RTK hooks installed for claude, codex, pi. Post-deploy dry-run shows
  `EXACT MATCH` across provider, routing, and library.

## Findings that constrain deployment

### 1. The gateway is reachable over Tailscale only

Measured from `cloud-vm-a` and `cloud-vm-c`:

| Route | Result |
|---|---|
| `http://<hub-tailscale-ip>:3425` | `200` from `cloud-vm-a`; `000` from `cloud-vm-c` |
| `http://<hub-public-ip>:3425` | `000` from both |

`cloud-vm-c` gets `000` on the Tailscale route because its `tailscaled` daemon is
not running — it is installed but the service is dead.

**Consequence:** Tailscale login is a hard prerequisite for any target, not an
optional component. A target that cannot reach the tailnet cannot use the gateway.

### 2. The `*-tailscale` SSH aliases in `~/.ssh/config` are stale

`cloud-vm-c-tailscale` and `cloud-vm-b-tailscale` both time out. The live
tailnet addresses differ from the ones recorded in `~/.ssh/config`.

**Consequence:** use the plain `host` aliases, which resolve over the public
route. Do not rely on the `-tailscale` aliases until `~/.ssh/config` is refreshed.

### 3. Tailscale auth key is required for non-interactive bootstrap

`bootstrap-vm.sh` can install Tailscale automatically, but `sudo tailscale up`
needs either an auth key (`TAILSCALE_AUTH_KEY`) or manual interactive login.

**Consequence:** supply `TAILSCALE_AUTH_KEY` at deploy time for fully automated
bootstrap, or run `sudo tailscale up` on each target manually. Without a key,
`bootstrap-vm.sh` reports `Tailscale: NEEDS AUTH` and continues with the rest.

### 4. The gateway is healthy

Verified against the real gateway with the `cloud-vms` caller key:

- `GET /v1/models` → HTTP 200, 63 models
- `magpie provider test` → passes on all four API surfaces
  (`chat`, `responses`, `anthropic`, `decide`)

### 5. The `magpie provider` CLI surface

Verified by probing a scratch provider and removing it afterwards:

| Command | Valid? |
|---|---|
| `magpie providers` | yes — lists providers |
| `magpie provider <id>` | yes — shows one provider |
| `magpie provider add <preset> <key> url=… id=… name=…` | yes |
| `magpie provider rm <id>` | yes |
| `magpie provider models <id> all` | yes |
| `magpie provider test <id>` | yes |
| `magpie provider refresh <id>` | yes |
| `magpie provider ls` | **no** — "magpie providers lists them" |
| `magpie provider remove <id>` | **no** — falls through to "show one provider" |

`magpie provider add` already exposes every model the gateway offers, so the
extra `magpie provider models <id> all` call in the original `provider-setup.sh`
was redundant (it is harmless).

### 6. Skill `source.dir` is hub-local but harmless

`library.json` records each skill's source as an absolute path into the hub's
`~/.skills-manager/skills/…`. That path does not exist on a target.

This is cosmetic: `magpie library sync` re-derives the agent-facing symlinks
from the extracted `~/.config/magpie/library/skills/` tree. Verified on
`laptop-vm` — 172 skill symlinks resolve into the local library, and
`magpie library` lists all 195 skills with their agent assignments.

**However**, `source.dir` DOES affect the canonical SHA-256 fingerprint used by
`main.sh --dry-run`. The fingerprint normalizes home-directory paths (`/home/<user>/`,
`/data/home/`, `/Users/<user>/`, `~/`) to `~/` before hashing, so machines with
different home directories still compare equal when content is identical.

### 7. Library bundle was stale

`~/magpie-library-bundle.tar.gz` was built at 16:20 while `library.json` had
changed at 17:59. Refreshed via `refresh-bundle.sh` before deploying.

### 8. `magpie library rtk install` hangs without agent CLIs

On a clean VM without `claude`, `codex`, or `pi` installed, `magpie library rtk
install` waits ~20 minutes before timing out because it cannot find agent hooks
to configure.

**Consequence:** `magpie-library-import.sh` now detects installed agent CLIs
gracefully and skips RTK setup for missing agents instead of failing.

## Dry-run output (historical snapshot — before ADR-013 catalog validation)

This sample predates ADR-013: its `EXACT MATCH` agent-routing rows were later
shown to include models the hub does not serve. Treat it as a record of the
path-normalization fix, not as current routing state.

```text
--- [1] CORE SYSTEM SOFTWARE (Installed Status) ---
TARGET                 TAILSCALE        T3 CODE                    MAGPIE BINARY
 target-vm         INSTALLED (1.104.5) CLI (daemon active)        INSTALLED (magpie 0.1.3399)
 cloud-vm-a          INSTALLED (1.104.5) NOT INSTALLED              NOT INSTALLED
 cloud-vm-c          INSTALLED (1.104.5) NOT INSTALLED              NOT INSTALLED
 cloud-vm-b          INSTALLED (1.104.5) NOT INSTALLED              NOT INSTALLED
 laptop-vm          INSTALLED (1.104.5) GUI (/usr/bin/t3code)      INSTALLED (magpie 0.1.3371)

--- [2] MAGPIE CONFIGURATION & REPLICA STATE (Source of Truth vs Target) ---
 target-vm         MATCHED (id: hub)      EXACT MATCH (3 on hub)   EXACT MATCH (195sk, 12mcp, 6sa)
 cloud-vm-a          NO MAGPIE              NO MAGPIE                NO MAGPIE
 cloud-vm-c          NO MAGPIE              NO MAGPIE                NO MAGPIE
 cloud-vm-b          NO MAGPIE              NO MAGPIE                NO MAGPIE
 laptop-vm          MATCHED (id: hub)      MODIFIED (3 on hub)      DIFFERENT (195sk, 13mcp, 6sa)
```

`laptop-vm` reports `DIFFERENT` because it carries 13 MCP servers against the
hub's 12 — it has one MCP the hub does not, which an overwrite deployment will
remove.

## Pi extension sync (added 2026-11-09)

`pi-extensions-sync.sh` replicates the host's git-tracked Pi extensions
(`~/.pi/agent/extensions/`, 174 files after the Magpie-owned exclusion) to a
target without sending GitHub credentials. Verified live on `target-vm`:

- First run: `created=174 changed=1 unchanged=0 pruned=0` (the 1 change is
  `magpie.ts`, whose remote copy differed from the host's).
- Second run: `created=0 changed=0 unchanged=175 pruned=0` (idempotent).
- Remote `node_modules` count: 0. Payload: 784K.
- SHA-256 of `magpie.ts`, `ai-memory-pi.ts`, `task-orchestrator/index.ts`
  identical on host and remote.
- Remote `settings.json` untouched (Magpie-managed).

### Magpie-owned extensions are excluded

`extensions/magpie.ts` carries the marker `// magpie: written by magpie, and
written again as its models change.` Magpie regenerates it on **each** machine as
that machine's model catalog changes, so the host's copy is not authoritative for
a target — it encodes the host's model list, not the target's.

`pi-extensions-sync.sh` detects this by content marker (first five lines
contain `written by magpie`) rather than by filename, so a newly Magpie-owned
extension is covered with no list to maintain. `--include-owned` overrides;
`--exclude <path>` adds ad-hoc skips. Skipped files are listed in the run output.

Live on `target-vm` after the fix:

- Run reports `Skipped (Magpie-owned): magpie.ts`; 174 files synced.
- `created=0 changed=0 unchanged=174 pruned=0` — `magpie.ts` never touched.
- Remote `magpie.ts` SHA-256 `389b8908…` (5422 B), the target's own file, not
  the host's `1d279d70…` (5170 B).
- Remote file count 175 (174 synced + the remote's own `magpie.ts`); no
  `.bak-sync` leftovers; no stray `~` directory.

Note: an earlier version of the tool overwrote the remote's `magpie.ts`. The
original was restored from the `.bak-sync` copy and the exclusion now prevents
recurrence.

See `docs/decisions/ADR-007-pi-extension-source-sync.md`.

## T3 environment pairing (added 2026-11-09)

`t3-pair.sh` prepares a target for T3 pairing and prints the operator command.
Verified live on `target-vm`:

- Produces `https://<env>-target-vm.<tailnet>.ts.net` (Tailscale Serve
  HTTPS), never a LAN URL. The script rejects any non-`.ts.net` result.
- `tailscale serve status` confirmed `/` → `http://127.0.0.1:3773`.
- The `t3 environment link` step is **not** run by the toolkit — it must be run
  on the operator's own machine.

See `docs/decisions/ADR-008-t3-environment-pairing.md`.

## Pi agent installation (added 2026-11-09)

`bootstrap-vm.sh --pi` installs `@earendil-works/pi-coding-agent` on the target.
The package manager is resolved from the target's `~/.pi/agent/settings.json`
`npmCommand` field, falling back to `bun` → `pnpm` → `npm`. Verified live on
`target-vm`:

- `bun add -g --ignore-scripts @earendil-works/pi-coding-agent` →
  `@earendil-works/pi-coding-agent@1.5.0` (122 packages, 2 postinstalls blocked).
- Binary lands at `~/.bun/bin/pi`, symlinked to `~/.local/bin/pi` so it shares the
  fleet PATH with `rtk`, `magpie`, and `t3`.
- `pi --version` → `1.5.0`; `pi --list-models` → 63 `magpie`/`hub/*` models.
- `npmCommand: ["bun"]` is written into the remote `settings.json` if absent
  (additive; the Magpie-managed `defaultModel` / `defaultProvider` /
  `defaultThinkingLevel` keys are preserved).

`uninstall-vm.sh --pi` removes the symlink and the global package.

See `docs/decisions/ADR-009-pi-agent-installation.md`.

## Full deployment pipeline

`main.sh --deploy` and the generated `remote-agent-plan.sh` now run, per target:

1. Upload library bundle + bootstrap scripts to `/tmp` (and stage the
   dependency installer under `/tmp/deps/lib` when present).
2. `bootstrap-vm.sh` — Tailscale, T3 Code, Magpie, provider `hub`, agent routing,
   library + RTK, **Pi agent binary**.
3. `pi-extensions-sync.sh` — replicate the host's tracked `~/.pi/agent/extensions/`.
4. `dotfiles-sync.sh` — replicate the host's tracked `dotfiles/` tree into the
   target's `$HOME`.
5. Cleanup staged bundles, scripts, keys, and `/tmp/deps` from `/tmp`.

Both the plan generation and the live deploy were re-verified after the change:
the emitted plan contains the Pi extension sync step and the `--pi` flag.

## Live uninstall and round-trip verification (tested 2026-11-09)

`uninstall-vm.sh` was live-tested on `target-vm` in controlled stages:

1. `--dry-run`: verified parsed options and execution plan without making changes.
2. `--rtk`: removed `~/.local/bin/rtk`.
3. `--pi`: removed `~/.local/bin/pi` symlink and ran `bun remove -g @earendil-works/pi-coding-agent`.
4. `--agents-config`: cleaned managed configs in `~/.claude/settings.json`, `~/.codex/config.toml`, `~/.pi`.
5. `--t3`: stopped & disabled `t3code.service`, removed `~/.local/bin/t3` and `~/.t3`.
6. `--magpie`: ran `magpie daemon uninstall`, killed lingering daemon processes with exact matching (`pkill -x magpie`), removed `~/.local/bin/magpie`, `~/.local/bin/magpie-web-launcher`, `~/.config/magpie`, `~/.cache/magpie`.
7. `--purge`: cleaned all staged `/tmp` files.

**Post-uninstall checks confirmed:**
- Binaries missing: `t3`, `magpie`, `rtk`, `pi` all absent from PATH.
- Services stopped/inactive: `t3code`, `magpie`.
- Dirs removed: `.t3`, `.config/magpie`, `.cache/magpie`, `.pi`.
- **Tailscale connection preserved:** SSH access remained uninterrupted throughout.

**Full round-trip re-deployment:**
- Running `./main.sh --deploy` on `target-vm` restored the complete fleet in 1m55s:
  - T3 Code 0.1.7 reinstalled + user service active.
  - Magpie 0.1.3430 reinstalled + user service active + 64 hub models.
  - 195 skills, 12 MCPs, 6 subagents imported.
  - Pi agent 1.5.0 reinstalled via `bun` + symlinked to `~/.local/bin/pi`.
  - 174 tracked extensions synced + machine's own `magpie.ts` regenerated/restored.
  - All 4 CLI binaries (`t3`, `magpie`, `rtk`, `pi`) resolving from `~/.local/bin`.
