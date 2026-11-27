# ADR-018: Operator packs install apps the registry does not own

## Status

Accepted - implemented as `lib/packs.sh`, `scripts/packs/agent-browser/`,
the `packs` probe mode in `scripts/probe.sh`, the `packs` group in
`status.sh`, the pack phase in `deploy.sh`, rule 9 in
`scripts/check-components.sh` and `scripts/test-packs.sh` (2026-11-25).

Extends ADR-003 (every installed thing is reported) and ADR-014
(config.toml is the only prerequisite).

## Problem

The registry in `lib/components.tsv` lists what the kit installs on every
target: Tailscale, magpie, Pi, T3, the extensions and their binary
dependencies. It is the right home for those, because ADR-003's parity
rule - installed by `deploy.sh`, reported by `status.sh` - only works when
the set is fixed and reviewable.

Operators also want apps the kit does not ship: `agent-browser` (a
headless Chromium over CDP, with an MCP server) is the first. Three
places were considered and rejected:

- **Commands in `config.toml`.** `config.toml` is parsed, never sourced
  (ADR-014), and `deploy.sh`/`status.sh`/`probe.sh` have no way to verify
  a command string. A typo would install nothing and report nothing,
  which is exactly the drift ADR-003 exists to prevent.
- **`extensions/lib/binary-deps.ts`.** That file is the source of truth
  for *Pi extension* binary dependencies, with consumer and severity
  semantics that mean nothing to an app on a headless VM. Reusing it
  would couple two unrelated lifecycles.
- **dcg-style packs.** dcg's `~/.config/dcg/packs` is data (paths and
  enabled lists), not code, and its policy is enforced by the tool that
  reads it. The bootstrap has no such reader, so packs had to be defined
  here.

## Decision

A **pack** is a directory with a `pack.toml` manifest and, when it
installs something, an `install.sh` (and `uninstall.sh` when it declares
one). Three sources, one loader:

```
scripts/packs/<name>/        shipped with the kit
$CONFIG_DIR/deploy/<name>/   the operator's own, next to config.toml
<custom_paths>/*/<name>/     directories named in config.toml
```

`config.toml` names the packs, nothing else:

```toml
[packs]
enabled = ["agent-browser"]
custom_paths = ["~/work/packs"]   # extra directories; ~ and relative
                                  # paths (from the config dir) both work
```

`enabled` is the only switch that installs. `custom_paths` only makes
packs discoverable; presence in a directory is not enough, because
`deploy.sh` runs as root and must never pick up a pack by accident. A
name found in two sources is an error, not a shadow.

`disabled` is a guard, not a second switch: it records packs this kit
must not install, naming one that is also `enabled` is an error, and it
may never name a registry component, which has no opt-out (ADR-003).

The manifest is a contract, and unknown keys are errors:

```toml
name = "agent-browser"
label = "agent-browser"
purpose = "Headless Chromium over CDP for agents, plus the browser MCP server."
version = "0.36.0"
probe = "agent-browser --version"
after = ["ext-deps"]
install = "script"
uninstall = "script"
```

- `name` must equal the directory name and match `[a-z0-9-]+`: it is an
  argument, a directory name and a status column.
- `probe` is required. A pack nothing can report on is refused, which is
  ADR-003 applied to packs.
- `after` may name packs or registry components. Components are treated as
  satisfied (they are installed first); a cycle among packs is an error.
- `install = "script"` requires `install.sh`; `install = "none"` installs
  nothing and is reported as such. `uninstall` follows the same shape.
  A pack must declare its uninstall or it is refused: `scripts/teardown.sh`
  cannot know about user packs, so `--uninstall` would otherwise leave
  junk behind while reporting success.

## Wiring

- `lib/packs.sh` is the only loader. It validates, resolves `after` into an
  install order, and prints `name<TAB>dir` lines. The target has no
  manifests and no checkout, so the control machine decides everything.
- `deploy.sh` installs packs after the registry components (step 3) and
  removes them before `scripts/teardown.sh` on `--uninstall` (step 2), in
  reverse order; the two target-side functions live in
  `lib/packs-deploy.sh`, sourced only by `deploy.sh`, because `deploy.sh`
  is already past the repo's file-size gate. A pack failure fails the host,
  for the same reason a
  component failure does. Every successful install appends the pack name to
  `$HOME/.rb-packs-installed` on the target, and the uninstall removes the
  union of that record and the currently enabled packs: config.toml at
  uninstall time is not evidence of what is on the host, so a pack disabled
  after it was installed is still removed, while a hand-installed
  `agent-browser` that no pack record names is left alone.
- `scripts/probe.sh` gains a `packs` mode that receives the enabled list
  (`name<TAB>probe` per line) as its argument and prints
  `name|state|version`.
- `status.sh` gains a synthetic `packs` group, present only when at least
  one pack is enabled, with the same overview column and drill-down as the
  registry groups. It is the one group whose cell cannot come from the
  shared `overview` probe, because the pack list lives on the control
  machine; it runs its own `probe_remote packs` call.
- `scripts/check-components.sh` rule 9 validates every shipped manifest
  and checks the wiring exists. Rule 6 exempts the `packs` probe mode,
  which no registry row can name.
- `scripts/validate.sh` runs `scripts/test-packs.sh` as its own section,
  and its uninstall-parity check scans `scripts/packs/*/*.sh` too: a
  marker a pack writes must be read by that pack's `uninstall.sh`, since
  `scripts/teardown.sh` cannot know about packs.
- `scripts/test-packs.sh` covers the contract: ordering, cycles, unknown
  keys, name/directory mismatch, missing scripts, collisions across all
  three sources, duplicate names in `enabled`, `after` naming a pack that
  is not enabled, `after` naming nothing at all, `custom_paths`
  discovery, the `disabled` guard and the `[packs]` type checks.

## Deviations from the first proposal

- **No declarative `release` kind.** The first sketch had
  `[install.release]` with pinned version, assets and sha256. No shipped
  pack needs it: `agent-browser` publishes no release assets (its npm
  tarball carries per-platform native binaries and a postinstall), so it
  ships as `script`. The kind is deferred until a pack needs it.
- **Positional arguments, not environment variables.** `install.sh`
  receives the version as `$1`, matching `scripts/coding-agent.sh`.
  `deploy.sh` stages and runs scripts with positional args throughout.
- **A pack script owns its host prerequisites.** The first shipped pack
  needs node >= 24, a writable npm global prefix (or passwordless sudo)
  and sudo for Chromium's system libraries; `install.sh` checks each and
  names the fix, and it links the binary into `~/.local/bin` so `probe`
  can resolve it on a non-interactive PATH. It writes
  `$HOME/.rb-installed-agent-browser`, the marker convention the other
  scripts already use, so `uninstall.sh` deletes `~/.agent-browser` only
  when this pack created it. A pack that writes such a marker must read
  it in its own `uninstall.sh`; `scripts/validate.sh` fails the kit when
  one does not.
- **No `group` field.** Every pack reports under the single `packs`
  group, so a third-party pack never needs a registry or drill-down edit.
- **`disabled` is pack-only.** The registry keeps "no opt-out flags"
  unchanged; no `required` column was added to `components.tsv`.
- **`after` must name something enabled.** A pack that names a pack and
  never gets it is reported as an unsatisfied dependency with both names,
  not as a cycle: the cycle message would send the reader looking at the
  wrong thing.

## Why agent-browser, and why not Magpie Browser

Magpie Browser is the operator's signed-in Chrome or Edge through a
hand-installed extension. It needs a GUI to set up, a gateway key per
browser, and a browser somebody can see: a login or captcha on a headless
VM is unrecoverable, which `GUIDE.md` already rules out ("a browser login
nobody sees is not a recovery plan"). `agent-browser` runs its own
headless Chromium over CDP, persists login state in a profile or state
file, and its daemon exits when idle, so nothing has to stay open. If the
operator's signed-in sessions are wanted, the answer is Chrome on the
workstation with the extension pointed at the remote gateway over
Tailscale - documentation, not a bootstrap component.

## Non-goals

- Per-target pack sets. `[packs]` is global; a pack that only makes sense
  on one host is not yet expressible.
- A `latest` channel. `version` is pinned in the manifest; floating
  versions make `status.sh` unable to say what should be there.
- Pack dependencies. `after` orders packs; it does not install them.
- A `registry` subcommand for discovering packs. Two directories and a
  name are enough until there are more sources.
