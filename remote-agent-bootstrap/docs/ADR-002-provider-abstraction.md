# ADR-002: Transport abstraction, with InstaBox as the first provider

## Status

Accepted — implemented as `lib/transport.sh` + `lib/ssh.sh` + `lib/instabox.sh`
+ `providers/instabox.sh` (2026-11-13).

Amended 2026-11-14 by `docs/ADR-006-local-config-and-accounts.md` (decision 5,
credential layout) and `docs/ADR-007-secret-delivery.md` (secret delivery is a
provider capability behind the transport seam).

**Decision 6 is superseded** by `docs/ADR-009-configuration-layout.md`
(2026-11-14): managed hosts live in `ssh_config` beside the operator's, in
marked blocks, not in one file each under `ssh.d/`. The reasoning below is kept
because it explains what the change was reacting to.

## Context

`remote-agent-bootstrap` bootstraps Magpie, the Pi agent and the fleet
extensions onto remote Linux hosts. Until now it assumed exactly one way to
reach a host: SSH, configured through
`~/.config/remote-agent-bootstrap/ssh_config`.

InstaBox (api.instabox.sh) is a hosted sandbox service that can *create* a
machine, not only reach one. Its API covers the same operations the bootstrap
needs (run a command, move a file, mint SSH credentials) plus a lifecycle the
SSH path never had (create, start, stop, delete).

More cloud providers are expected. Each will differ in how a machine is
created, how it is reached, and how credentials are issued — but the
bootstrap itself (install Magpie, add the provider, sync extensions, set
agent routing) is the same work for every provider.

The question is where to put the seam.

## Decision

1. **A narrow transport interface, not a provider framework.**
   `lib/transport.sh` defines seven operations:

   | Operation | Purpose |
   |---|---|
   | `transport_resolve` | pick a transport for a target |
   | `transport_ensure_ready` | make the target reachable, wait for it |
   | `transport_reachable` | cheap liveness check |
   | `transport_run` | run a command |
   | `transport_run_script` | stage and run a script |
   | `transport_put` / `transport_get` | move a file |
   | `transport_extract_tar` | bulk transfer and extract |
   | `transport_ssh_argv` | an argv for a real SSH session |

   Two implementations ship: `lib/ssh.sh` (traditional SSH) and
   `lib/instabox.sh` (InstaBox API). `deploy.sh`, `status.sh` and `t3-pair.sh`
   call only the interface, so they carry no provider-specific branches.

2. **Machine lifecycle lives in a provider CLI, not in the bootstrap.**
   `providers/instabox.sh` owns create, start, stop, delete and list.
   `deploy.sh` only reaches a target; it never creates or destroys one. A
   traditional SSH host has no lifecycle, so the lifecycle CLI is per provider
   by construction.

3. **No provider registry, no generic resource model, no plugin discovery.**
   There is one provider implementation. A registry would be a guess about the
   second provider's shape, and a provider-neutral resource model
   (`Machine`, `Volume`, `Image`, ...) would be the lowest common denominator
   of several clouds — a model of nothing. Revisit when a second provider
   implementation exists.

4. **A target is written `<transport>:<name>`.**
   `instabox:dev-box` selects the InstaBox transport. A bare name is a
   traditional SSH host, so every existing invocation keeps working
   unchanged.

   A bare name the kit already knows as one of its InstaBox machines —
   declared under an account, or listed by an account's machine list —
   resolves to the InstaBox transport instead. The reason is that the
   default is wrong for exactly those names: the kit asked the DNS for a
   host that has no DNS name, the target came back offline, and the
   report never said why. The default only changes for names the kit
   recognises; an unknown bare name is still an SSH host, so a typo is
   still a DNS failure and never a silent attempt to create a machine.
   The explicit prefix is unchanged and still the clearest way to write
   a provider target.

5. **One credential store, one SSH config file.**
   `~/.config/remote-agent-bootstrap/config.env` holds `INSTABOX_API_KEY`
   alongside `MAGPIE_GATEWAY_KEY` and `TAILSCALE_AUTH_KEY`, with the
   precedence the bootstrap already used (environment, then config.env, then
   an interactive prompt). `~/.config/remote-agent-bootstrap/ssh_config`
   stays the only SSH config file; `~/.ssh/config` is never touched.
   (Amended by ADR-006: the credential store gains a second scope, and
   `target.env` joins it. `ssh_config` is unaffected.)

6. ~~**Provider-managed hosts get one file each in `ssh.d/`.**~~
   *Superseded by ADR-009.* The original decision, kept for the reasoning:
   `ssh_config` holds a single `Include .../ssh.d/*.conf` line. Each managed
   sandbox gets `ssh.d/<name>.conf`. Deleting a sandbox is one `rm` of one
   file, which cannot damage a neighbouring host's entry. Hand-written hosts
   stay in `ssh_config` itself.

   What changed: a managed entry is a rotating SSH token, not a static `Host`
   block. `write_ssh_entry` replaces its file whole, and `refresh_known_host`
   finds its host by taking the *first* `HostName` in the file — both are safe
   only while a file holds exactly one host. ADR-009 keeps the file-per-host
   isolation that made those operations safe, by keeping the managed blocks
   inside one file but scoping every read and write to a single `Host` block.

## Consequences

- Adding a second provider is: implement the transport interface, add a
  `providers/<name>.sh` lifecycle CLI. `deploy.sh` does not change.
- The bootstrap scripts gained one indirection and no provider branching.
- `providers/instabox.sh` writes an SSH token into `ssh.d/<name>.conf`. That
  is a credential at rest in a file with mode 0600, inside a directory with
  mode 0700. The alternative (an SSH certificate backed by the user's own
  key) avoids the secret but needs a renewal path, because certificates
  expire within 24 hours. The token is the simpler trade at this size.
  (ADR-009: the token moves into a marked block in `ssh_config`. The
  credential-at-rest property is unchanged; `ssh_config` is 0600 in a 0700
  directory.)
- The InstaBox transport adds an API dependency (`curl`, `jq`) to the control
  machine. The SSH transport needs neither.
- **Trigger to revisit this ADR:** when a second provider is requested. The
  interface will probably need widening — AWS needs key-pair management and
  instance tags, and a provider whose API is not REST-shaped will not fit
  `lib/api.sh` at all.

## Alternatives considered

### Branch on the provider inside deploy.sh
Rejected. The failure mode is deferred rework on a live-tested script that
touches SSH, credentials, file transfer and local config state across many
hosts. The seam costs one interface file to establish now.

### A full plugin framework (providers.d/, manifests, discovery)
Rejected. One provider exists. A framework with one implementation is
speculative, and the repo's own ADR-001 already rejected a 4,000-line kit
that grew ahead of its use.

### A provider-neutral resource model
Rejected. Hetzner, InstaBox, AWS and Fly have different primitives. Their
lowest common denominator would not model any of them well.

### Exec-only InstaBox transport (no SSH at all)
Rejected. T3 pairing and some Magpie flows need a real SSH session, and
operators expect `ssh <name>` to work. The transport mints a short-lived SSH
token for those cases rather than requiring the operator to configure
anything.

## Notes on the InstaBox API that shaped the design

These are the facts the implementation depends on. Each was verified against
the live API.

| Fact | Consequence |
|---|---|
| Every mutating request needs an `Idempotency-Key` header (1-200 printable ASCII) | `ib_idem_key` generates one per mutation |
| Lifecycle calls return `202` with an operation | `ib_wait_operation` polls `GET /v1/operations/{id}?wait=25s` |
| `POST /v1/machines/{id}/start` takes an ID, not a name | every reference is resolved to an ID first |
| `DELETE /v1/machines/{id}` needs `X-Confirm-Delete: <id-or-name>` | the delete sends the sandbox ID |
| `POST /exec` caps the command at 65,536 bytes and stdin at 1 MiB | scripts are staged as files, and stdin over 1 MiB goes through the Files API |
| The Files API (`PUT`/`GET /v1/machines/{id}/files`) takes up to 5 GiB and has no exec body cap | the ~28 MiB extensions archive is transferred this way |
| The Files API has no delete route | a temporary upload is removed with `rm` over exec |
| Exec runs as the login user with `HOME=/data/home` | the bootstrap asks the target for its home rather than assuming `~/.pi/agent` resolves the same way |
| SSH tokens work until revoked, the sandbox is deleted, or the key is revoked | a token stays valid across a stop, so `stop` keeps the SSH config entry |

## Verification

- `bash -n` on every script
- `./deploy.sh --help`, `./status.sh --help`, `./t3-pair.sh --help` and
  `./providers/instabox.sh --help` print usage
- Live against the InstaBox sandbox `tanyongshengdotcom`
  (`m_agq3szbdusrzgsjq5tgqyjyaqm`):
  - `providers/instabox.sh auth` — saved the key to `config.env` at mode 0600
  - `providers/instabox.sh list` — lists the sandbox and its SSH config state
  - `providers/instabox.sh stop` — sandbox reached `stopped`, SSH entry kept
  - `providers/instabox.sh start` — sandbox reached `running`, SSH entry written
  - `providers/instabox.sh delete --dry-run` — confirms the name and the entry
    it would remove
  - `providers/instabox.sh create --name x` — refused with `quota_exceeded`
    (free plan, 1 of 1 sandboxes); the error is reported, not swallowed
  - `ssh -F ssh_config <name>` — connects with the generated entry
  - `deploy.sh instabox:<name>` — installed Magpie 0.1.4060 and T3 Code 0.1.9
    and synced 33 extensions plus `dotfiles/` into `/data/home/.pi/agent`
  - `deploy.sh <name>` — the same deploy over the SSH transport, with the
    same result
  - `status.sh instabox:<name>` and `status.sh <name>` — identical results
  - `t3-pair.sh` over both transports — byte-identical output
  - `deploy.sh` to a *stopped* sandbox — the transport started it first

Not verified, because the free plan does not allow it: a successful
`create`, and a real `delete` against a live sandbox. Both paths are
exercised in dry-run and against a non-existent sandbox (which returns
`not_found` correctly).
