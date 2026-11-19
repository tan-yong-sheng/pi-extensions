# SPEC: Minimal Remote Agent Bootstrap — Instabox, T3 pairing, and reversible undo

Status: Draft for review, revision 3
Owner: pi-01a1d550 (SPEC owner). Slices A, B and C are assigned to the other sessions.
Branch: `feat/remote-agent-bootstrap-minimal` at `4dd4dc7`
Scope: `remote-agent-bootstrap/` in this repository.

Revision 2 corrected revision 1 against the accepted ADRs (section 11).
Revision 3 records the operator's Round 3 answers and the Slice C decisions
the operator made directly in session `pi-01a1d51e` (section 13).

## 1. Goal

Give one operator a repeatable path from an Instabox API key to a remote machine that runs Tailscale, the Magpie daemon, T3 Code and the Pi coding agent, and that is paired into the local T3 Code app without the operator copying a pairing code by hand.

Give one operator a reliable way to undo that work, with snapshots as the way back.

The reference is PR #106 (`feat/remote-agent-bootstrap-kit`). That kit stays dropped. The 4,081-line fleet footprint, the web console, the interactive TUI and the custom sync scripts do not come back.

## 2. What already exists

Verified in `feat/remote-agent-bootstrap-minimal` at `4dd4dc7`.

| Capability | Implementation |
|---|---|
| Machine create, start, stop, delete | `providers/instabox.sh` on `POST /v1/machines`, `/start`, `/stop`. Every mutation carries an `Idempotency-Key` and accepts `--dry-run`. |
| Snapshot create and list | `providers/instabox.sh snapshot` and `snapshots` on `POST /v1/machines/$id/snapshots` and `GET /v1/snapshots`. |
| Create and deploy in one command | `providers/instabox.sh create --name <n> --bootstrap` chains into `deploy.sh instabox:<n>`. |
| Deploy apps on the target | `deploy.sh` over the transport seam, driven by the registry `lib/components.tsv`. |
| Uninstall apps on the target | `deploy.sh --uninstall <target>` runs `scripts/teardown.sh` on the target in reverse order. |
| Remote pairing code creation | `t3-pair.sh` runs `t3 pair` on the target and parses `Token`, `Pairing URL`, `Expires`. |
| Reachability without Tailscale | Instabox REST `exec` endpoint, or a managed SSH token in `ssh.d/<name>.conf`. |
| Secrets and targets | `config.env` holds the four secrets at mode 0600. `vms.txt` lists targets. `ssh.d/` holds per-machine SSH entries. |
| Component parity is enforced | `scripts/check-components.sh` fails the build when a deployed component is not a reported component. |

## 3. Gaps this SPEC closes

**Gap 1 — the local T3 app is never linked.** `t3-pair.sh:268` prints `t3 environment link <url> --pairing-code <token> --access <mode>` and stops. The operator copies and runs it by hand.

**Gap 2 — the local link is never dropped.** The string `unlink` appears nowhere in the minimal branch. `deploy.sh --uninstall` removes the remote T3 service but leaves the local T3 Code environment pointing at a machine that no longer exists.

**Gap 3 — no snapshot teardown.** Snapshot create and list work. There is no snapshot delete verb, and restore exists only as a documented endpoint, `POST /v1/machines/{id}/restore`.

**Gap 4 — the non-Tailscale pairing path still exists.** `t3-pair.sh:84` accepts `--no-tailscale`. The operator decided Tailscale is always required, so the flag goes away.

## 4. Decisions taken

From the operator's Round 1 and Round 2 answers, plus the ADR conformance pass:

1. One session owns this SPEC. The other two sessions implement distinct slices, one owner per file.
2. Monitoring uses `list_pi` snapshots plus a 15-minute scheduled wakeup, and `send_pi_message` for direct verification. The channel was refused until the operator ran `/cross-session-resume`.
3. The tool links the local T3 app itself by default, with a flag to print only.
4. `t3-unpair.sh` is ported from `feat/remote-agent-bootstrap-unpair` at `2a8aad7`, not rewritten.
5. v1 adds both a snapshot delete verb and a snapshot restore verb to the provider CLI.
6. Default undo unpairs and uninstalls, and keeps the machine and the snapshots unless flags say delete.
7. Tailscale is always required for pairing. The non-Tailscale path is removed.
8. Each command has exactly one inverse, and the inverse lives beside it.
   `deploy.sh --uninstall` is the inverse of `deploy.sh`. `t3-unpair.sh` is the
   inverse of `t3-pair.sh`. There is no `remove-deploy.sh`.
9. The provider stays at `providers/instabox.sh`. The `providers/` directory
   is the home for each cloud backend, and more backends are planned.
10. The deploy is deterministic. There are no per-component opt-out flags.
11. The status surface is organised by product group, not by component.

## 5. Operator surface

Per `ADR-004-user-surface.md`, the surface is a small set of top-level scripts, and a new script needs a job no existing script does.

| Script | The one job |
|---|---|
| `deploy.sh` | Make a target ready, and undo that with `--uninstall`. |
| `status.sh` | Say what a target has. |
| `t3-pair.sh` | Pair a T3 environment, and link it locally. |
| `t3-unpair.sh` | Drop the local T3 link and tear down the remote T3 surface. |
| `providers/instabox.sh` | Manage InstaBox sandboxes and snapshots. |

`t3-unpair.sh` earns its place under the ADR rule because `deploy.sh --uninstall` has no local-link job. It is a symmetric counterpart to `t3-pair.sh`, and both are about the T3 link rather than the deploy.

`providers/instabox.sh` stays where it is. The operator supports more cloud hosting in future, and `providers/` is the directory that holds one script per backend. The path is not the problem the ADR was solving; the ADR's actual rule — a new script needs a job no existing script does — is what this work keeps.

## 6. Slice A — provider snapshot verbs

Owner: `pi-01a1d40c`. Files: `providers/instabox.sh`, `lib/instabox.sh`, `lib/api.sh`.

- `providers/instabox.sh` does not move. No reference updates are needed for a path that did not change.
- Add `snapshot-delete <snapshot-id>`.
- Add `snapshot-restore <machine-ref> --snapshot <id>`.
- Both verbs follow the existing provider conventions: `--dry-run`, an `Idempotency-Key` on the mutating call, a per-step status line, and cleanup of local state where applicable.
- `snapshot-delete` must not delete a snapshot that a live machine was created from without an explicit `--yes`.

## 7. Slice B — pairing and unpair

Owner: `pi-01a1d4f7`. Files: `t3-pair.sh`, `t3-unpair.sh`.

- Port `t3-unpair.sh` from `feat/remote-agent-bootstrap-unpair` at `2a8aad7`. Port first, then reconcile with the ADR-003 surface rule.
- `deploy.sh --uninstall` also drops the local T3 link, so a full teardown is one command. `t3-unpair.sh` stays for the case where the remote is already gone and only the local link survives. This is the ADR-015 "uninstall is unpair" rule, and it is the only change `deploy.sh` needs from this slice.
- `t3-pair.sh` gains a link step. Reuse the proven shape from the kit branch `t3-pair.sh:285-311`, which resolves the local `t3` CLI, runs `environment link`, recovers the environment id from the output, and fails with the printed command when no local CLI is found.
- `t3-pair.sh` loses `--no-tailscale`. Tailscale is always required. The tool fails fast with a clear message when the Tailscale Serve endpoint is absent, instead of minting a LAN URL that is rarely reachable.
- `t3-unpair.sh` drops the local link with `t3 environment unlink <environment-id>`, and tears down the remote `t3code` service and the Tailscale Serve mapping.

## 8. Undo semantics

The operator's rule: every command that installs something has an inverse, and the inverse is a flag on the same command when the same command did the installing. There is no `remove-deploy.sh`.

| Command | Its inverse |
|---|---|
| `deploy.sh <target>` | `./deploy.sh --uninstall <target>` |
| `t3-pair.sh <target>` | `./t3-unpair.sh <target>` |
| `providers/instabox.sh create` | `providers/instabox.sh delete` |
| `providers/instabox.sh snapshot` | `providers/instabox.sh snapshot-delete` |

`deploy.sh --uninstall <target>` already implements the ordered teardown. ADR-003 documents it as eight steps. Two additions.

**Addition 1 — the local T3 link comes out.** The uninstall now also drops the local T3 environment link, so a full teardown is one command. `t3-unpair.sh` remains available for the case where the remote is already gone and only the local link survives.

**Addition 2 — snapshots are optional and explicit.** The provider gains the snapshot verbs. Deleting a machine is still a separate, confirmed act, and the uninstall still stops at the sandbox boundary per ADR-003.

Undo stays idempotent. Each step reports `done`, `skipped` or `failed` and continues past a failure, so a partial undo can be re-run.

## 9. Verification

Before a slice is called done:

```bash
for f in deploy.sh status.sh t3-pair.sh t3-unpair.sh providers/instabox.sh lib/*.sh scripts/*.sh; do
  bash -n "$f" || exit 1
done
./scripts/check-components.sh
./deploy.sh --help
./status.sh --help
./t3-pair.sh --help
./t3-unpair.sh --help
./providers/instabox.sh --help
```

Runtime checks on a live sandbox:

- `providers/instabox.sh snapshot-delete <id>` and `providers/instabox.sh snapshot-restore` against a real snapshot.
- `t3-pair.sh <target>` confirms the environment appears in `t3 environment list`.
- `t3-unpair.sh <target>` confirms it disappears.
- `deploy.sh --uninstall <target>` confirms the remote components are gone and the local link is dropped.

`scripts/check-components.sh` must keep passing. Any new component or probe mode is registered in `lib/components.tsv` in the same change.

## 10. Risks

- **Unverified endpoint.** `POST /v1/machines/$id/snapshots` and `GET /v1/snapshots` are verified in the code. The snapshot delete endpoint is not. Slice A confirms it against the live API before coding it.
- **Unverified local T3 CLI.** The sandbox denied execution of `~/.local/bin/t3` with "Permission denied". The link and unlink invocations come from `t3-pair.sh:268` and the kit branch `t3-pair.sh:285-311`, not from the CLI's own help. Both commands are verified against the real CLI before shipping.
- **ADR numbering.** Settled. ADR-003 is `ADR-003-component-parity.md`, because `AGENTS.md:51` and `README.md:19` cite it. `ADR-003-user-surface.md` is renamed `ADR-004-user-surface.md` and amended. `pi-01a1d51e`'s grouped-status ADR is ADR-005. The `ADR-004-t3-code-headless-vs-gui.md` claim is in the old kit branch's `docs/decisions/` series and does not collide.
- **Two sessions in one worktree.** `pi-01a1d51e` created branch `feat/remote-agent-bootstrap-grouped-status` inside the shared minimal worktree and swept untracked files into `stash@{0}`. That stash held this SPEC. One session per worktree is required from here on.
- **The opt-out flags are a breaking change.** Removing `--no-t3`, `--no-magpie-daemon`, `--no-coding-agent` and `--no-ext-deps` changes the deploy contract. `README.md` and `GUIDE.md` document all four, and `lib/components.tsv` carries each flag in its install spec. Slice C owns the registry, `deploy.sh` and `status.sh`; it must update the docs in the same change.

## 11. Corrections in revision 2

| # | Revision 1 said | Correction |
|---|---|---|
| 1 | A new `undo.sh` entrypoint | Removed. ADR-003 states the rule that a new script needs a job no existing script does, and undo is already `deploy.sh --uninstall`. |
| 2 | Provider path `providers/instabox.sh` | Changed to top-level `instabox.sh`, which is what ADR-003 specifies. The move is not implemented yet in the branch. |
| 3 | A per-machine state file for undo | Deleted. ADR-003 makes undo work without it, and no evidence showed a need for one. |
| 4 | Tailscale "defaults to required" | Changed to "always required". `t3-pair.sh:84` still accepts `--no-tailscale`, and that flag must be removed. |
| 5 | Two ADR-003 files unexamined | ADR-003 stays component-parity, because `AGENTS.md:51` and `README.md:19` cite it. The user-surface ADR becomes ADR-004, and that rename is now done. |
| 6 | Provider moved to top-level `instabox.sh` | Reverted in revision 3. The operator keeps `providers/instabox.sh` because more cloud backends are planned. |
| 7 | Undo surface had no local-link rule | Made explicit in revision 3 and in ADR-004: `deploy.sh --uninstall` also drops the local T3 link. |

## 13. Round 3 answers and the Slice C decisions

The operator answered two questions in the main session and gave the Slice C
decisions directly in session `pi-01a1d51e`. Both sets are recorded here.

**Q1 — where the provider script lives.** Keep `providers/instabox.sh`. More
cloud backends are planned, and `providers/` is the directory that holds one
script per backend. Slice A therefore does not move the file and does not
rewrite the path references. Revision 2's move is withdrawn.

**Q2 — how the undo is exposed.** The operator's rule is that each command has
exactly one inverse, and the inverse sits beside the command it undoes.
`deploy.sh --uninstall` is the inverse of `deploy.sh`. `t3-unpair.sh` is the
inverse of `t3-pair.sh`, because pairing and unpairing are separate jobs on
separate hosts. A `remove-deploy.sh` would be a second name for a flag that
already exists, and would be the first thing to drift out of step with
`deploy.sh`.

**Q5 — the opt-out flags.** The deploy is a deterministic install. The four
per-component opt-out flags go away: `--no-t3`, `--no-magpie-daemon`,
`--no-coding-agent`, `--no-ext-deps`. `--coding-agent <name>` stays, because
it selects an agent rather than opting out of one. `--library` stays, because
it is additive (planned; not yet implemented).

**Q1–Q4 — the status grouping.** The status surface is organised by product
group, and the overview carries one column per group.

| Group | Components |
|---|---|
| `tailscale` | tailscale |
| `magpie` | magpie, magpie-daemon, provider, agent-routing |
| `t3` | t3 |
| `pi` | pi, extensions, ext-deps |
| `dotfiles` | dotfiles-repo, dotfiles |

The narrow drill-downs (`status.sh provider`, `status.sh ext-deps`) are
removed, not aliased. The group drill-downs are one wide table per group, and
they carry the detail the narrow tables had. The `dotfiles` group owns the
tracked tree in `~/.pi/agent/dotfiles` and the `~/.config` mirror derived
from it; the operator confirmed the mirror target is `~/.config`.

**Registry shape.** `lib/components.tsv` gains a `group` column, and every
component belongs to exactly one group. `scripts/check-components.sh` verifies
that every group has both a probe mode and a `status.sh` drill-down, on top of
the component-level checks it already does.

**Group probe modes.** Component probe modes stay as the data sources. Group
probe modes are added as `group:<name>`, and the drill-downs read those, so
one remote round trip per host serves a whole wide table.

## 12. Non-goals

- A web console, TUI menu, or dispatcher.
- A second provider beyond Instabox.
- Fleet scheduling, autoscaling, or cost policy.
- Snapshot sharing across machines.
- A per-machine state ledger.
