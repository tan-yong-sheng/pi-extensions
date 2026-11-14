# ADR-009: One SSH config file, co-edited by the operator and the kit

## Status

Proposed (2026-11-14). No implementation yet. Amends ADR-002 decision 6 and
ADR-006 decisions 1 and 2.
Decisions 1, 2 and 7 are amended by `docs/ADR-010-centralized-config-toml.md`.

## Context

The kit keeps two places for the same fact — which host is which:

- `~/.config/remote-agent-bootstrap/ssh_config` — the operator's file. Hand-written
  `Host` blocks for traditional SSH servers.
- `~/.config/remote-agent-bootstrap/ssh.d/<name>.conf` — the kit's file. One
  block per managed InstaBox sandbox, holding a live SSH token.

The operator adds a host by editing `ssh_config`. The kit adds a host by writing
`ssh.d/`. Two files, two mechanisms, one purpose. The split was ADR-002
decision 6, made when a managed entry was a static `Host` block; it stopped
being a good trade once the entry became a rotating credential.

Three concrete costs, all verified in the code:

1. **`--all` cannot see managed hosts.** `deploy.sh:129-145`, `status.sh:189-205`,
   `t3-pair.sh:102-118` and `t3-unpair.sh:97-113` each parse `ssh_config` for
   `Host` lines and read `ssh.d/` never. `ssh_config` holds an
   `Include ssh.d/*.conf` line, but the parser does not follow includes. A fleet
   of only InstaBox sandboxes produces zero targets for `--all`.
2. **`vms.txt` exists to work around that.** It is read first when present and
   shadows `ssh_config` entirely, but nothing in the current code writes it. A
   stale `vms.txt` hides every host in `ssh_config`.
3. **A token rotation is a whole-file replace.** `write_ssh_entry`
   (`providers/instabox.sh:184`) does `cat > "$path"`. That is safe only because
   the file holds one host and nothing else. In a shared file it would destroy
   the operator's blocks.

`refresh_known_host` (`providers/instabox.sh:216-218`) has the mirror problem:
it finds a host with `awk 'tolower($1)=="hostname" {print $2; exit}'`, which
takes the **first** `HostName` in the file. Verified:

```
$ awk 'tolower($1)=="hostname" {print $2; exit}' multi.conf
203.0.113.10        # asked about dev-box, got cloud-vm-a's host
```

In `ssh.d/<name>.conf` one file is one host, so first-match and the-host are the
same. In one shared file they are not, and a `snapshot-restore` would re-record
the wrong host's key.

Magpie (`yetone/magpie`, HEAD `08f77528`) solves the same problem for another
tool's config, and its answer is the one worth copying:

- `internal/edit/` edits one key and leaves comments, ordering and indentation
  intact.
- `internal/edit/mark.go` writes a `# magpie: ` comment above every line it
  writes. `withoutNotes()` strips exactly those lines on undo; the operator's own
  lines are never touched.
- `internal/edit/file.go:130` `WriteAtomic` writes to a temp file and renames
  over the target, so a reader sees the old file or the new one, never half.
  A write whose bytes equal the file's current bytes is skipped, so a no-op does
  not move the mtime.
- `internal/provider/provider.go:824-870` refuses to overwrite a file that does
  not parse, and falls back to `.bak` (the last good generation) rather than
  treating a broken file as empty.
- `internal/lastgood/lastgood.go:112` keeps the previous generation as `.bak`
  before every write.

Magpie's own files are machine-owned; the code that writes into *someone else's*
config is `internal/agent/`, and that is the precedent for this ADR.

## Decision

### 1. One SSH config file

*Amended by ADR-010 decision 8: `ssh_config` keeps the operator's hand-written
hosts and the kit's managed blocks, but the kit's blocks are generated from
`config.toml`. The operator's hosts stay in OpenSSH format, in
`~/.config/remote-agent-bootstrap/ssh_config` — never in `~/.ssh`.*

`~/.config/remote-agent-bootstrap/ssh_config` holds every host the kit knows:
the operator's hand-written blocks and the kit's managed blocks, in one file.

```
~/.config/remote-agent-bootstrap/
├── config.env      # 0600 — control plane
├── target.env      # 0600 — values delivered to targets
├── ssh_config      # 0600 — every host, operator's and managed
└── ssh_known_hosts # 0600 — host keys for managed hosts
```

`ssh.d/` is removed. `vms.txt` is removed.

### 2. The kit marks what it writes

Every block the kit writes carries a marker comment directly above it:

```sshconfig
# remote-agent-bootstrap: managed — do not edit
Host dev-box
    HostName ssh.instabox.sh
    Port 22
    User ibssh_xxx
    StrictHostKeyChecking accept-new
    UserKnownHostsFile /home/tys203831/.config/remote-agent-bootstrap/ssh_known_hosts
    IdentitiesOnly yes
    PasswordAuthentication no
```

The marker is what makes a shared file safe. The kit removes exactly the blocks
it marked, and nothing else. An unmarked `Host` block is the operator's, always,
even when it names a managed machine.

### 3. The kit writes whole blocks, and writes them atomically

The kit never edits a line inside a block. It replaces the whole managed block
and writes the file through a temp file and a rename.

- **Replacement** is scoped to one `Host` block: from the marker line to the
  line before the next `Host` block or the end of the file. Verified against a
  file with three blocks; the extractor returns the requested block and stops at
  the next `Host`.
- **Atomicity** means a reader — `ssh` starting up, an operator's editor
  saving, another instance of the kit — sees the old file or the new one.

A write whose result is byte-identical to the current file is skipped, so
repeated deploys do not churn the mtime.

### 4. A file that does not parse is never overwritten

If `ssh_config` cannot be parsed as a sequence of `Host` blocks, the kit stops
and says so. It does not treat the file as empty and start over, and it does not
write a backup of a file it could not read.

Before every write the current file is copied to `ssh_config.bak`. The backup is
taken only when the current file parses; one that does not is copied aside as
`ssh_config.bad-<timestamp>` and left alone.

### 5. `~/.ssh` is never read and never written

The kit passes `-F "$SSH_CONFIG_FILE"` to every `ssh` and `scp`, which already
keeps `~/.ssh/config` out of the picture. Two more directives, written by the
kit at the top of `ssh_config`, keep the rest of `~/.ssh` out too:

```sshconfig
# remote-agent-bootstrap: managed — do not edit
IdentityFile none
UserKnownHostsFile /home/tys203831/.config/remote-agent-bootstrap/ssh_known_hosts
GlobalKnownHostsFile /home/tys203831/.config/remote-agent-bootstrap/ssh_known_hosts
```

Verified with `ssh -G`:

| Directive | Effect |
|---|---|
| `IdentityFile none` | the default `~/.ssh/id_rsa`, `id_ed25519`, … are not offered |
| `UserKnownHostsFile <path>` | `~/.ssh/known_hosts` is not read |
| `GlobalKnownHostsFile <path>` | `/etc/ssh/ssh_known_hosts` is not read |

`IdentityFile none` is a global default, so a host that needs a key names one
explicitly. A key the operator wants the kit to use lives under the kit's own
directory.

**This is a breaking change for an existing setup.** A hand-written block that
relied on the default `~/.ssh/id_ed25519` stops working until it names its key
explicitly. The operator moves the keys themselves; the kit does not touch
`~/.ssh` in either direction, and never will.

### 6. `known_hosts` is the kit's, and lives in the kit's directory

`ssh_known_hosts` is already the kit's own file and is already what managed
hosts use. With the top-level `UserKnownHostsFile` above, it becomes what
*every* host uses. `known_hosts` is not a new file; this is the existing one
under the existing name.

### 7. Host discovery reads one file

*Amended by ADR-010 decision 8: discovery reads `ssh_config` **and** the
`[[machines]]` entries in `config.toml`, and reconciles them against the
provider API.*

`--all` parses `ssh_config` for `Host` blocks and nothing else. There is no
second source and nothing to shadow.

The parser must distinguish the operator's hosts from the kit's, because the
kit's `IdentityFile none` at the top of the file is a global default and every
host inherits it — that is intended. A managed host is recognised by its
marker; a hand-written one is not.

### 8. Name collision is checked against the managed blocks

ADR-006 decision 2 required `create` to refuse a name whose `ssh.d/<name>.conf`
names a different machine. The check moves to the managed blocks of
`ssh_config`: `create` refuses when a managed block for that name carries a
`# machine:` line naming a different ID.

```
ERROR: 'dev-box' already names a different machine in ssh_config.
       Delete it, or create this machine under another name.
```

A managed block without the `# machine:` line — written by an older build — is
treated as a collision, because overwriting an unknown machine's entry is the
failure the check exists to prevent.

### 9. Undo removes only what the kit wrote

`deploy.sh --uninstall` and `providers/instabox.sh delete` remove the managed
block for that machine, and the marker line with it. The operator's blocks and
the top-level directives stay.

## Consequences

- `ssh.d/` and `vms.txt` go away. `~/.config/remote-agent-bootstrap/` holds
  four files: `config.env`, `target.env`, `ssh_config`, `ssh_known_hosts`.
- `--all` finds managed and hand-written hosts from one file, so the
  discovery bug in the four scripts is fixed by the same change.
- A token rotation rewrites one block in one file. This is the highest-risk
  write in the kit and needs its own tests: a rotation must not disturb the
  operator's blocks or another machine's block.
- The kit gains a small block-oriented editor: parse, extract, replace, write
  atomically. It replaces the `awk` first-match parsing in
  `refresh_known_host` with a block-scoped one.
- An operator who edits `ssh_config` by hand while a deploy is running is safe:
  the deploy's write is atomic, and the next deploy re-reads the file.
- The `~/.ssh` isolation is a real break for existing setups. It is recorded
  in the upgrade notes, not discovered at the first failed `ssh`.

## Alternatives Considered

### Keep `ssh.d/` and only add markers and atomic writes

Rejected. It keeps two mechanisms for one purpose, which is the thing the
operator asked to remove. It also leaves `--all` broken for InstaBox-only
fleets unless `ssh.d/` is globbed separately, which is the two-source
discovery this ADR deletes.

### In-line the managed blocks but keep the first-match `awk` parser

Rejected, and this is the failure the ADR exists to prevent: the parser would
re-record the wrong host's key on `snapshot-restore`, corrupting an unrelated
host's entry while leaving the restored sandbox still failing.

### A `rb host add` / `rm` CLI that owns `ssh_config` outright

Rejected. It gives the kit sole ownership, which is the two-system model again
in a new shape: the operator would have to learn a command instead of editing a
file. It also adds a sixth entrypoint, against ADR-004.

### Rewrite `ssh_config` whole on every change

Rejected. A whole-file rewrite is what `write_ssh_entry` does today, and it is
safe only because the file holds one host. In a shared file it destroys the
operator's work. Magpie's atomic write is necessary; a whole-file *rewrite* is
not.

### Move the operator's hosts into `ssh.d/` too

Rejected. It inverts the problem: the operator's file becomes a directory of
one-host files, which is worse to edit by hand than one file.

### Leave `~/.ssh` alone

Rejected, by explicit operator instruction. The isolation is cheap to implement
(three directives) and the cost is a one-time key migration.

## Open Questions

1. **Key migration.** The operator moves their keys out of `~/.ssh`. Should the
   kit print the exact commands when it detects a `Host` block with no
   `IdentityFile`? A hint is cheap and the break is silent otherwise.
2. **Ordering.** Should the kit's managed blocks go at the top of the file or
   the bottom? At the top, a managed host's settings are read before any
   operator block that might match the same name. At the bottom, the operator's
   blocks keep priority in ssh's first-match-wins rule. First-match-wins makes
   the bottom the safer choice, but it also means an operator block that names a
   managed machine silently overrides it.
3. **Duplicate names.** An operator block and a managed block with the same
   `Host` name: ssh takes the first. The collision check in decision 8 is
   about the machine ID, not about a duplicate `Host` line. Should the kit
   refuse to write a managed block whose name an operator block already uses?

## Verification

Facts established against the code and against `ssh -G` on this machine
(2026-11-14):

| Fact | Evidence |
|---|---|
| `--all` reads `ssh_config` only | `deploy.sh:129-145`, `status.sh:189-205`, `t3-pair.sh:102-118`, `t3-unpair.sh:97-113` |
| The parser does not follow `Include` | no `ssh.d` reference in any of the four scripts except `deploy.sh:343` (uninstall) |
| `vms.txt` is never written | no `> "$VMS_FILE"` anywhere in the tree; it shadows `ssh_config` when present |
| `write_ssh_entry` replaces the whole file | `providers/instabox.sh:184`, `cat > "$path"` |
| `refresh_known_host` takes the first `HostName` | `providers/instabox.sh:216-218`; demonstrated against a two-host file |
| `IdentityFile none` removes the `~/.ssh` defaults | `ssh -F t4.conf -G demo` → `identityfile none` |
| A top-level `UserKnownHostsFile` applies to every host | `ssh -F t3.conf -G demo` and `-G other` → the same path |
| Magpie marks its own lines and strips only those | `internal/edit/mark.go`, `MarkTag = "magpie: "`, `withoutNotes()` |
| Magpie refuses to overwrite an unparseable file | `internal/provider/provider.go:824-870`, `ErrUnreadable` |
| Magpie keeps a last-good backup | `internal/lastgood/lastgood.go:112`, `Keep()` |

To be verified during implementation:

| Check | Expected |
|---|---|
| `create` writes a managed block; operator's blocks unchanged | byte-identical operator region |
| `start` rotates the token | only that machine's block changes |
| `delete` removes the managed block | operator's blocks and the top-level directives survive |
| `snapshot-restore` re-records the host key | the restored host's key, not a neighbour's |
| `--all` lists hand-written and managed hosts | both, from one file |
| `ssh_config` unparseable | the kit stops, does not write, says which file |
| `ssh -F ssh_config <host>` | resolves with `~/.ssh` unread |
