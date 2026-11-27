# ADR-017: The control-plane keys have one declared list

## Status

Accepted — implemented in `lib/config.sh` (`RB_CONTROL_KEYS`,
`rb_control_keys`, `rb_control_key_attr`), `deploy.sh` (`load_control`) and
`scripts/test-config.sh` (2026-11-25).

## Context

The `[control]` table holds the kit's own settings: the few keys the deploy
and the preflight read. Today that list was written down in four places that
had to agree by hand:

- `deploy.sh` `load_control` enumerated the names to export.
- `lib/preflight.sh` read `MAGPIE_GATEWAY_KEY` and `TAILSCALE_AUTH_KEY` as
  environment variables.
- `README.md` carried the environment-variable table.
- `GUIDE.md` carried the `[control]` example.

Adding a control key meant finding all four. Missing one produced a key that
`deploy.sh` exported but the docs never mentioned, or a preflight that
checked a variable nothing set. The list had no single source.

The deeper issue is that "environment variable" is overloaded across three
jobs that must not collapse into one namespace:

- `[control]` — settings the kit itself reads.
- `[accounts.<name>]` — provider credentials the kit uses to reach a
  provider.
- `[target]` — credentials a workload on the target machine reads.

A single flat env map would merge these planes and delete the guarantee that
a `[target]` value is never exported into the kit's own environment.

## Decision

1. **One declared list.** `RB_CONTROL_KEYS` in `lib/config.sh` is the single
   declaration of the `[control]` keys, one per line as
   `NAME:required:kind`:

   ```text
   MAGPIE_GATEWAY_KEY:required:secret
   MAGPIE_GATEWAY_URL:optional:setting
   TAILSCALE_AUTH_KEY:optional:secret
   ```

2. **`deploy.sh` consumes the list.** `load_control` calls
   `rb_control_export` (`lib/config.sh`), which iterates `rb_control_keys`
   instead of a hardcoded list, so a key is exported the moment it is
   declared. The environment still wins over `config.toml`, and only
   `[control]` names are exportable — `[target]` and `[accounts]` are never
   exported. That precedence contract is unchanged. The export lives in
   `lib/config.sh` so the tests can drive the production path without
   running the deploy.

3. **`required` and `kind` are schema, validated rather than enforced.**
   `scripts/test-config.sh` asserts that every line has the
   `NAME:required|optional:secret|setting` shape, that the names are unique,
   and that the known keys carry the right flags. It also drives
   `rb_control_export` against a fixture config to prove a declared key is
   exported, a key already in the environment is left alone, and a key the
   manifest does not declare is never exported. No production code
   branches on the `required` and `kind` fields yet. They exist so a future consumer (status
   reporting, a stricter preflight) has a declared source instead of another
   hand-maintained list. This is deliberately minimal: the manifest earns its
   keep by removing the four-place duplication, not by adding behaviour.

4. **The target plane stays deferred.** `[target]` is untouched. It has no
   production consumer, and the `docs/secrets-hooks-spec` branch records the
   2026-11-16 decision that target-plane credential delivery is not
   scheduled. This ADR does not revive it, and it does not add a per-host env
   source (`value`, `file`, `secret`) — that work stays in the
   `.scratch/instabox-direct-secrets` spec until the SSH question is decided.

## What this does not do

- Does not migrate `MAGPIE_GATEWAY_URL` into `[target]` for the target's
  magpie config. That is target-plane work and is deferred with it.
- Does not add keyring or Bitwarden reads. The targets are headless Linux
  VMs with no keyring daemon, and the kit runs non-interactively, so a
  keyring read could block on an unlock prompt. When a second source is
  needed, reads go behind one seam rather than being scattered.
- Does not change `lib/preflight.sh`. It still reads environment variables;
  the manifest does not alter its behaviour. Wiring `required` into the
  preflight is a separate change if wanted.
- Does not deprecate or remove `[target]`. Removal is its own schema change.

## Amendments

None.

## References

- `lib/config.sh` — `RB_CONTROL_KEYS`, `rb_control_keys`,
  `rb_control_key_attr`, `rb_control_export`, `rb_config_export_control`
- `deploy.sh` — `load_control`
- `lib/preflight.sh` — `rb_preflight_deploy`
- `scripts/test-config.sh` — manifest shape tests, the export tests, and the
  docs drift guard
- `README.md`, `GUIDE.md` — `[control]` documentation
- ADR-014 (`config.toml` is the only prerequisite)
- ADR-015 (the deploy validates its credentials before it spends money)
- The configuration-layout ADR (ADR-009) lives on the
  `docs/secrets-hooks-spec` branch, not on `main`; the env-wins precedence
  it records is unchanged here.
