# ADR-012: Verify Applied Agent Routing Profiles Instead of Counting CLI Output

## Status

Accepted — implemented and verified live on `target-vm` (2026-11-10).
**Superseded in part by ADR-013**: config-presence alone was not sufficient;
the verifier now also checks that the hub can serve the model.

## Context

The fleet dry-run reported agent routing as `EXACT MATCH (4 on hub)` while the
host actually configures **7** agents to route through the hub. The count came
from:

```bash
magpie ls 2>/dev/null | grep -c 'hub/group'
```

That signal is wrong in three ways:

1. **`magpie ls` omits agents whose CLI binary is not installed on the target.**
   On `target-vm`, DeepSeek Harness (`dsh`) and Hermes Agent (`hermes`)
   have no CLI binary, so `magpie ls` prints `CLI not found` and drops their
   model line — even though magpie *did* write their config.
2. **`magpie ls` renders the same model with different prefixes** depending on
   the agent: `hub/group/group-coding-router` for Claude/Codex versus
   `magpie/hub/group/group-coding-router` for OpenCode/Pi.
3. **It only matched `hub/group`, excluding other hub providers** such as
   `hub/cline/...` (hermes) and `hub/cliproxyapi/...` (crush).

Worse, `agents-setup.sh` runs every `magpie <agent> <setting>` command with
`|| true`, so **a failed model assignment is invisible**: the replay exits 0
even when magpie could not resolve the model. Verified on the target — the
`crush` assignment fails with *"hub's model list has no
cliproxyapi/agnes/agnes-2.5-flash"* because the remote cannot reach the
gateway's `/v1/models` endpoint, and no config file is ever written. The
dry-run reported the target as healthy.

## Decision

Verify what actually landed, by reading each agent's own configuration file back
and comparing it against `agents-setup.sh`.

New file: **`verify-agent-routing.py`**

- Parses the expected `(agent -> model)` pairs from `agents-setup.sh`, handling
  both the 2-arg form (`magpie <agent> <model>`) and the 3-arg named-setting
  form (`magpie <agent> small <model>`).
- Reads the **selected** model from each agent's own top-level setting:
  `claude` → `model`, `codex` → `model`, `opencode` → `model`,
  `pi` → `defaultModel`, `dsh` → last `model:` in the patch layer,
  `hermes` → `model.default`, `crush` → `small_model`.
- **Never searches the file for the model string.** Agent config files embed the
  entire provider model catalog — `~/.claude/settings.json` on the target holds
  69 `hub/...` model references — so a substring search would report a false
  positive for every agent.
- Accepts the setup script on stdin (`-`) so the caller need not stage a file.
- **Always exits 0.** A missing agent is a warning, never a deploy blocker.

### Reporting

Three outcomes per agent:

| Output | Meaning |
|---|---|
| `[ok] <agent> <model>` | Config written and the selected model matches |
| `[ok] <agent> <model> (CLI not installed; config verified)` | Same, but the agent's CLI binary is absent on the target |
| `[missing] <agent>: expected <model>, found <other>` | The profile did not land |

The CLI-presence distinction is informational only. An absent CLI does **not**
mean the config is wrong — magpie writes the config either way. It is reported
because the operator may want to install the CLI.

### Integration

- `bootstrap-vm.sh` calls `verify_agent_routing()` after the agents replay and
  adds `Agent Routing Check: OK` or `Agent Routing Check: WARN (N agent(s) not
  applied)` to the execution summary. The summary only fails on `FAILED`, so a
  `WARN` does not block the deploy.
- `main.sh --dry-run` runs the same verifier against the target and prints the
  not-applied agents beneath the status table:
  ```
  [!] Agent routing profiles not applied on target-vm: crush.small
      (warning only - the deploy is not blocked. ...)
  ```
- The verifier is uploaded alongside `bootstrap-vm.sh` and `agents-setup.sh` in
  both the deploy path and the `--emit-plan` output, and removed during cleanup.

### Rationale for gating on config state, not CLI presence

Gating on CLI presence would report `dsh` and `hermes` as unsynced when their
configs are in fact correct, and would still miss `crush`, whose failure is a
genuine unapplied profile. Reading the config back distinguishes the two
failure modes that a CLI-presence check cannot.

## Consequences

- The dry-run now reports the number of agent routing profiles **verified on the
  target**, up from an incorrect 4.
- `agents-setup.sh` no longer swallows every Magpie failure: model assignments
  use `|| { ...; fail=1; }` guards and the replay exits non-zero, so a failed
  *write* is loud. What this check still covers is the gap a successful replay
  leaves: a profile that was written but points at a model the hub does not
  serve (see ADR-013).
- See ADR-013 for what the first version of this check still missed.

## Verification

Live on `target-vm` (Debian 13, x86_64), 2026-11-10:

- `python3 verify-agent-routing.py /tmp/agents-setup.sh` on the target →
  `6 ok, 2 ok-without-CLI, 1 not-applied`
- `./main.sh --deploy` → `DEPLOY_EXIT=0` with
  `Agent Routing Check: WARN (1 agent(s) not applied)` in the summary
- `./main.sh --host target-vm --dry-run` →
  `EXACT MATCH (6 on hub)` plus the not-applied warning for `crush.small`
- Extension sync: `created=5 changed=8 unchanged=164` (177 files)
- Dotfiles sync: `created=0 changed=0 unchanged=20` (20 files)

The "6 ok" figure above was later shown to be misleading: 5 of those 6 agents
pointed at a model the hub does not serve. See ADR-013.
