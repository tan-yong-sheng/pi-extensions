# ADR-003: Every deployed component is a reported component

## Status

Accepted — implemented as `lib/components.tsv` + `scripts/check-components.sh` (2026-11-13).

## Context

`remote-agent-bootstrap` deploys a target and then reports on it. Two scripts
grew out of step with each other:

- `deploy.sh` installed Tailscale, Magpie, the Magpie daemon, the hub
  provider, T3 Code, and the extensions tree.
- `status.sh` reported Tailscale, Magpie, T3 — and nothing else. The Magpie
  daemon, the provider, and the extensions tree were installed but invisible.
  A target whose provider had silently broken still showed a green `MAGPIE`
  column.

The same drift happened twice already in this repository's history. The
original kit (PR #106) synced `extensions/` to the target but installed none
of the external binaries the extensions call, so `dcg` — the destructive
command guard — was absent and its guard **failed open**: every command was
allowed and nothing warned. The kit's own source comment said so, in a
script that was not part of the deploy path anyone ran.

A written rule ("deploy.sh components must appear in status.sh") would drift
the same way. The rule needs a mechanical check.

## Decision

**One registry, two readers, one check.**

1. **`lib/components.tsv` is the single source of truth.** One row per
   component:

   ```
   key|label|probe_mode|kind|install|notes
   ```

   `kind` is `deploy` (deploy.sh installs it) or `inspect` (deploy.sh installs
   nothing; status.sh reports what it finds). `install` is a comma-separated
   list of specs — `script:<name>[:<opt-out-flag>]` or
   `archive:<path>[:<opt-out-flag>]` — so the registry also carries the flag
   that skips each component.

2. **Both scripts read it.**
   - `deploy.sh` walks the registry and installs each `deploy` row.
   - `status.sh` builds its overview columns from the registry, so a new
     component appears in the overview without a second edit, and offers a
     drill-down per component.

3. **The overview probe returns keyed output.** `scripts/probe.sh` returns
   `key:value|key:value|...` and `status.sh` reads a column by key. A new
   component cannot shift the columns of an existing one.

4. **`scripts/check-components.sh` enforces the parity** and runs in CI. It
   fails when:
   - a registry row has no probe mode, or no status.sh drill-down
   - a `script:` spec names a script that does not exist
   - an `archive:` spec names a path that is not git-tracked
   - a script under `scripts/` is not registered (it could never run)
   - a probe mode is not registered (it would report an invisible component)
   - either script stops reading the registry

5. **Opt-outs are uniform and per component.** `--no-t3`, `--no-magpie-daemon`,
   `--no-coding-agent`, `--no-ext-deps`. Each maps to exactly one registry
   row, so skipping a component is always visible in the registry rather
   than spread across a flag parser.

## Consequences

- A component cannot be installed without appearing in the overview, and the
  check fails the build if it is.
- The overview has more columns. It is the only place where the cost of
  completeness is visible, and it is what makes a broken component visible.
- `status.sh` has one table shape per component. That is the price of a
  drill-down that says something specific rather than repeating a
  present/missing flag.
- The registry is a data file, not code. Adding a component means: one
  registry row, one probe mode, one status.sh case, one deploy script — and
  the check tells you which of those you forgot.

## Alternatives Considered

### A written rule in AGENTS.md, no check
Rejected. AGENTS.md is read by agents, not enforced by CI. The failure mode
is silent and exactly the one this ADR exists to prevent.

### Keep the two scripts independent, add a review checklist
Rejected. A checklist depends on a reviewer noticing. The whole point is
that the failure is invisible.

### Generate both scripts from the registry
Rejected for now. The deploy and status paths differ enough — secrets to
stage, dry-run wording, per-component drill-down shapes — that generation
would need a template language, which is a larger system than the problem
warrants. The registry plus the check gets the same guarantee at a fraction
of the cost.

### One column per component, no drill-downs
Rejected. A single OK/MISSING column per component cannot distinguish
"installed but the service is down" from "installed and working", which is
the distinction that matters when something breaks.

## Verification

- `scripts/check-components.sh` passes on the current registry.
- The check was verified to fail on a deliberately broken registry: a row
  naming a missing script and an unregistered probe mode both produced
  failures and a non-zero exit.
- `bash -n` on every script.
