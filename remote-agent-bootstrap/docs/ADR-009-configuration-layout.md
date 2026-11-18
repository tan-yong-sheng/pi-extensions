# ADR-009: Configuration layout and co-editing

## Status

Accepted (2026-11-14). Implemented on this branch (2026-11-16): the config is
one `config.toml`, parsed with `tomllib` and never sourced; writes are atomic
and scoped to marked regions; `ssh_config` holds every host, operator's and
managed.

Amends ADR-002 decision 6, ADR-006 decisions 1, 2 and 3, and supersedes the
file layout in ADR-006 §1. Merges the formerly separate ADR-010 (centralized
config.toml) into this document.

Decisions 2 and 3 are amended by `docs/ADR-011-account-resolution.md`, which
removes the default account and makes a machine's account discovered rather
than declared.

Decision 6's requirement that the file be parsed rather than sourced holds
throughout. `docs/ADR-016-direct-secrets.md` adds a table to that file that
the kit reads but never writes, and keeps it outside the marked region.

## Context

The kit keeps credentials, host definitions and machine state in
`~/.config/remote-agent-bootstrap/`. The layout grew in three steps:

1. **ADR-002** put every credential in one file, `config.env`.
2. **ADR-006** split that file in two — `config.env` for the control plane,
   `target.env` for values delivered to targets — and added multi-account API
   keys via a flat prefix convention (`--account work` → `WORK_INSTABOX_API_KEY`).
3. **ADR-009 (original)** added `ssh_config` (operator's hosts + kit's managed
   blocks) and `ssh_known_hosts`, and removed `ssh.d/` and `vms.txt`.

The result was five files, of which the operator filled in three:

```
~/.config/remote-agent-bootstrap/
├── config.env      # 0600 — control plane
├── target.env      # 0600 — values delivered to targets
├── ssh_config      # 0600 — operator's hosts + kit's managed blocks
├── ssh.d/<name>.conf  # 0600 — one per managed sandbox (removed)
└── ssh_known_hosts # 0600 — host keys
```

Three things went wrong.

### 1. The multi-account scheme does not scale

ADR-006 decision 3 resolves an account to a prefixed variable:

```
--account work   →  WORK_INSTABOX_API_KEY   (falls back to INSTABOX_API_KEY)
--account        →  INSTABOX_API_KEY
```

Two accounts and three credential types is six flat variable names with a
naming convention to remember, and a seventh for every target secret. ADR-006
anticipated this and deferred it: *"One `credentials.d/<account>.env` per
account — Rejected for now… Revisit with the second provider."* The second
provider arrived, and the flat scheme is now the thing the operator complains
about.

### 2. Splitting by file does not keep the two planes apart

The two files are loaded by *sourcing*, not parsing:

```bash
if ! { set -a; . "$CONFIG_FILE"; } 2>/dev/null; then
```

Five scripts do this: `deploy.sh:77`, `status.sh:61`, `t3-pair.sh:65`,
`t3-unpair.sh:64` and `providers/instabox.sh:63`. `set -a` exports every
variable the file defines, into every child process the script starts. A
target-plane `GH_TOKEN` therefore reaches every `git`, `ssh` and `scp` child.
ADR-006's own consequence section names this: *"It must read values
explicitly, not with `set -a`: exporting a GitHub token into every `git`/`ssh`/`scp`
child is an avoidable local exposure."* Splitting the file is a mitigation, not
a fix — the mechanism is what leaks.

### 3. The operator edits generated files

`ssh_config` holds the operator's hand-written hosts *and* the kit's managed
blocks. The operator has to know which part of a file is safe to touch, and
the kit has to parse a file that humans also edit. The ergonomic half is
unsolved: three files, two of them partly generated.

### 4. `--all` cannot see managed hosts, and `vms.txt` is a workaround

`deploy.sh:129-145`, `status.sh:189-205`, `t3-pair.sh:102-118` and
`t3-unpair.sh:97-113` each parse `ssh_config` for `Host` lines and read
`ssh.d/` never. The parser does not follow `Include ssh.d/*.conf`. A fleet of
only InstaBox sandboxes produces zero targets for `--all`.

`vms.txt` exists to work around that. It is read first when present and
shadows `ssh_config` entirely, but nothing in the current code writes it. A
stale `vms.txt` hides every host in `ssh_config`.

`refresh_known_host` (`providers/instabox.sh:216-218`) has the mirror problem:
it finds a host with `awk 'tolower($1)=="hostname" {print $2; exit}'`, which
takes the **first** `HostName` in the file. Verified:

```
$ awk 'tolower($1)=="hostname" {print $2; exit}' multi.conf
203.0.113.10        # asked about dev-box, got cloud-vm-a's host
```

In `ssh.d/<name>.conf` one file is one host, so first-match and the-host are
the same. In one shared file they are not, and a `snapshot-restore` would
re-record the wrong host's key.

### 5. A token rotation is a whole-file replace

`write_ssh_entry` (`providers/instabox.sh:184`) does `cat > "$path"`. That is
safe only because the file holds one host and nothing else. In a shared file
it would destroy the operator's blocks.

### The precedents worth copying

**Magpie** (`yetone/magpie`, HEAD `08f77528`) solves the same problem for
another tool's config:

- `internal/edit/` edits one key and leaves comments, ordering and indentation
  intact.
- `internal/edit/mark.go` writes a `# magpie: ` comment above every line it
  writes. `withoutNotes()` strips exactly those lines on undo; the operator's
  own lines are never touched.
- `internal/edit/file.go:130` `WriteAtomic` writes to a temp file and renames
  over the target, so a reader sees the old file or the new one, never half.
  A write whose bytes equal the file's current bytes is skipped, so a no-op
  does not move the mtime.
- `internal/provider/provider.go:824-870` refuses to overwrite a file that
  does not parse, and falls back to `.bak` (the last good generation) rather
  than treating a broken file as empty.
- `internal/lastgood/lastgood.go:112` keeps the previous generation as `.bak`
  before every write.

Magpie's own files are machine-owned; the code that writes into *someone
else's* config is `internal/agent/`, and that is the precedent for this ADR.

**dcg** (`Dicklesworthstone/destructive_command_guard`, read at `37d1473`) is
a configuration system that solved the same problem — a human and a tool
co-editing one file — and is worth copying precisely because it is not ours.
Verified against the source, not the README:

- **One TOML file, sections by concern** (`~/.config/dcg/config.toml`):
  `[general]`, `[policy]`, `[policy.rules]`, `[packs]`.
- **An explicit precedence ladder** (`docs/configuration.md`): CLI flags →
  environment variables → explicit config path → user config → system config.
- **Two write paths, and the careful one is the surgical one.**
  `Config::save_to_user_config` (`src/config.rs:5626`) serialises the whole
  document with `toml::to_string_pretty` and rewrites the file — comments are
  lost. The other path, `enable_codex_hook_state_at` (`src/cli.rs:17923`),
  parses into `toml_edit::DocumentMut` and changes one key, and its comment
  says so: *"the rest of config.toml is preserved via `toml_edit`"*
  (`src/cli.rs:17912`). `Cargo.toml:44` pins `toml_edit = "0.25"` with the
  note *"Preserves formatting when editing TOML files"*.
- **Atomic writes that refuse to clobber** (`write_settings_atomic`,
  `src/cli.rs:20998`): the target is canonicalised so the rename lands on the
  real file, the staging file is `.dcg-settings-<pid>.tmp`
  (`src/cli.rs:21029`) created with `create_new(true)`
  (`src/cli.rs:21036`) so a pre-existing staging file is never truncated and a
  symlink is never followed, and the file is made private on Unix before any
  sensitive value is written.
- **Ownership markers** on everything it generates:
  `// dcg-amp-plugin: generated by \`dcg install --amp\`; do not edit.`
  (`src/cli.rs:16649`), and a consistent refusal message — *"is dcg-owned but
  does not match the canonical plugin"* — when the file has drifted.
- **An include mechanism for user-supplied rules**: `[packs].custom_paths`
  (`src/config.rs:2144`).

Where dcg **cannot** be copied: its config holds no secret values. The only
matches for key/token/secret in the live `~/.config/dcg/config.toml` are pack
*names* (`"secrets.vault"`, `"secret_disclosure"`); its rules live in separate
YAML pack files. Our config is where the API keys live. The divergence is
real, deliberate, and recorded in decision 4 below.

## Decision

### 1. One hand-edited file: `config.toml`

`~/.config/remote-agent-bootstrap/config.toml` is the only file the operator
fills in.

```toml
# remote-agent-bootstrap configuration
# https://github.com/tan-yong-sheng/pi-extensions/tree/main/remote-agent-bootstrap

[accounts.work]
instabox_api_key = "ibk_..."

[accounts.personal]
instabox_api_key = "ibk_..."

[control]
magpie_gateway_key = "sk-..."
magpie_gateway_url  = "http://100.94.91.88:3425"
# tailscale_auth_key = "tskey-..."   # optional

[target]
GH_TOKEN = "ghp_..."
```

`config.env` and `target.env` are removed. Their contents become
`[control]` and `[target]`. The two-plane distinction survives — it is now
visible in the file's structure rather than in which file a value happens to
sit in.

The file is mode 0600. It holds credentials, so it must.

### 2. `[accounts.<name>]` holds credentials, `[control]` holds the rest

*Amended by ADR-011 decision 1: there is no default account. The fallback
chain below is removed — an account is resolved explicitly, or the command
fails.*

Two kinds of credential need different names:

- **Provider keys** belong to a workspace and are selected by `--account`.
  They live in `[accounts.<name>]`.
- **The kit's own settings** — the Magpie gateway key and URL, the Tailscale
  auth key — are not account-scoped. They live in `[control]`.

```
--account work   →  [accounts.work].instabox_api_key
```

The flat prefix convention of ADR-006 decision 3 is superseded. A new account
is a new table, not a new variable name.

**`[accounts.default]`** was the account used when `--account` is not given.
*Removed by ADR-011 decision 1.* It fell back to `[control].instabox_api_key`
and then to the `INSTABOX_API_KEY` environment variable; ADR-011 removes
both, because a silent fallback is how the wrong workspace gets chosen.
A machine's account is now discovered from the API (ADR-011 decision 2).

### 3. Machine declarations are nested under their account, and optional

*Amended by ADR-011 decision 3: the declaration moves from a flat
`[[machines]]` table to `[[accounts.<name>.machines]]`, and it becomes
optional — a machine's account is discovered, not declared.*

The fleet the operator intends to run may be written in the file, grouped
under the account that owns it:

```toml
[accounts.work]
instabox_api_key = "ibk_..."

[[accounts.work.machines]]
name = "dev-box"

[accounts.personal]
instabox_api_key = "ibk_..."

[[accounts.personal.machines]]
name = "laptop-vm"
```

`name` is the machine name and the SSH alias. The nesting *is* the reference
to the account, so there is no `account = "..."` string to mistype.

A declaration is a **statement of intent, not a cache of the provider's
state**. The InstaBox API remains the authority on what exists, and it is
also the authority on which account owns a machine (ADR-011 decision 2). A
declaration pins an account and records intent; it is not required, and a
machine with no declaration is discovered like any other.

`providers/instabox.sh create` adds a declaration under the account that
created the machine; `delete` removes it.

### 4. Credentials live inline, in the one file — a deliberate divergence from dcg

 dcg keeps no secret values in `config.toml`. Ours does, and this is a decision,
not an oversight.

The alternative — secrets in a separate file or an external manager — costs a
second file (the thing this ADR removes), or a runtime dependency on a secret
manager (Bitwarden, Vault), or an environment-variable convention that has to
be documented and remembered per secret. For a control machine that already
holds a 0600 key file, one 0600 file that is easy to read and easy to edit is
the smaller cost.

What the divergence buys, and what it must not cost:

- The file is 0600 and its directory is 0700. The kit creates them that way and
  refuses to proceed if they are wider.
- The file is outside the repository, so it never reaches git.
- **A target-plane value is never exported.** `[target]` is read explicitly by
  the delivery code, exactly as ADR-006 required. This is the guarantee the
  old file split was trying to buy, and it is now enforced by selection rather
  than by file placement.
- Secret values are never written to a log, a command line, a process
  argument list, or an error message. `providers/instabox.sh auth` verifies a
  key against the API *before* writing it.

### 5. Layering: environment variables override file values

 dcg's precedence ladder (`docs/configuration.md`) is the model: CLI flags →
environment variables → explicit config path → user config → system config.

For this kit, the first two layers. The environment-variable layer is
removed by ADR-011 decision 1: `$INSTABOX_API_KEY` is not a fallback, so an
account must come from the file or from `--account`.

| Layer | Example | Beats |
|---|---|---|
| CLI flag | `--account work` | everything below |
| Explicit path | `CONFIG_FILE=/tmp/other.toml` | the default path |
| User config | `~/.config/remote-agent-bootstrap/config.toml` | — |

This preserves the behaviour that exists today, where a value already set in
the shell wins over the file (`deploy.sh` deliberately does not override
existing environment variables). It also gives a test a way to point the kit at
a fixture without touching the operator's real configuration.

A system-wide config (`/etc/remote-agent-bootstrap/config.toml`) is not
adopted. It would need a root-owned file whose contents a non-root operator
cannot change, which is a different trust model than this kit has.

### 6. The kit reads by parsing, and never sources the file

`tomllib` (Python 3.11+) parses the file. It is a parser, so a value is
selected rather than exported:

```bash
# control plane: only these become environment variables
eval "$(config_export control)"

# target plane: a value, never an export
gh_token="$(config_get target GH_TOKEN)"
```

`set -a; . "$CONFIG_FILE"` is removed from all five scripts. The
`deploy.sh:77` leak — a target-plane GitHub token exported into every child
process — is closed by this change, not merely mitigated.

**Runtime requirement:** `python3` ≥ 3.11 on the *control* machine, for
`tomllib`. The kit already requires `curl` and `jq` on that machine and
already probes for `python3` and `node` on targets (`scripts/probe.sh:99`),
so this is one more probe rather than a new class of dependency. `Bun.TOML.parse`
is a fallback if `python3` is missing, but `python3` is the supported path:
it is in the standard library of any current Linux, and Bun is a target-side
runtime the control machine does not otherwise need.

**No TOML writer.** `tomllib` is read-only, and `tomli_w` and `tomlkit` are
not installed. This is not a problem, because the kit never rewrites the file
whole — see decision 7.

### 7. The kit edits surgically, inside marked regions, and writes atomically

The kit owns regions of `config.toml` and `ssh_config`, delimited by markers:

```toml
# remote-agent-bootstrap: managed — do not edit
[accounts.work]
instabox_api_key = "ibk_..."
# remote-agent-bootstrap: end
```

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

The rules, from Magpie and dcg:

- **Whole-region replacement.** The kit replaces the text between the markers.
  It never edits a value in place inside a region it did not write.
- **Atomic write.** Temp file, then rename. The temp file is created with
  `O_EXCL` so a pre-existing staging file is never truncated and a symlink is
  never followed, and it is chmod 0600 before any secret is written into it.
  This follows dcg's `write_settings_atomic` (`src/cli.rs:20998`).
- **Skip a byte-identical write.** Repeated deploys do not churn the mtime.
- **Never overwrite a file that does not parse.** The kit stops and names the
  file.
- **Keep a backup.** `config.toml.bak` and `ssh_config.bak` before each write;
  an unparseable file is copied aside as `config.toml.bad-<timestamp>` or
  `ssh_config.bad-<timestamp>` and left alone.

**Why regions and not key-level edits for `config.toml`.** TOML forbids
declaring the same table twice:

```
$ printf '[accounts.work]\na = 1\n\n[accounts.work]\nb = 2\n' | python3 -c 'import tomllib,sys; tomllib.load(sys.stdin.buffer)'
tomllib.TOMLDecodeError: Cannot declare ('accounts', 'work') twice (at line 4, column 15)
```

So a region cannot be split across two places, and the kit cannot append a
second `[accounts.work]` table to add one key to an account it does not own.
Marked regions keep the kit's output contiguous and unambiguous. Verified: a
file with a user table, a user comment, a marked region and a `[target]`
table survives a region replacement and still parses.

Inside a region the kit writes plain TOML text it composes itself, so it
needs no TOML *writer* — only a parser for reading and a text editor for
writing.

**For `ssh_config`,** the kit never edits a line inside a block. It replaces
the whole managed block and writes the file through a temp file and a rename.
Replacement is scoped to one `Host` block: from the marker line to the line
before the next `Host` block or the end of the file.

### 8. `ssh_config` stays OpenSSH format, and the operator's hosts stay there

`ssh_config` is **not** TOML and never will be. The `ssh` binary parses that
file itself, in OpenSSH's own format:

```
$ ssh -F /tmp/notssh.toml -G somehost
/tmp/notssh.toml line 1: no argument after keyword "[accounts.work]"
/tmp/notssh.toml: terminating, 2 bad configuration options
```

OpenSSH's format has `ProxyJump`, `Match`, tunnels and `IdentityFile`
defaults that TOML cannot express, and the operator's personal hosts are
exactly the hosts that need them. Moving them into TOML would be a
regression.

So the split is by **who writes it**, not by format:

| File | Who writes it | In the file? |
|---|---|---|
| `config.toml` | the operator | **yes — the only file you fill in** |
| `ssh_config` | the operator's hosts; the kit's managed blocks | no — generated for the kit's hosts |
| `ssh_known_hosts` | the kit | no |
| `ssh.d/<name>.conf` | removed | no |
| `config.env`, `target.env` | removed | no |

The operator's hand-written `Host` blocks stay in
`~/.config/remote-agent-bootstrap/ssh_config` — **never** `~/.ssh/ssh_config`,
and the kit never reads or writes `~/.ssh` at all. The operator's hosts and
the kit's managed blocks coexist in that one OpenSSH-format file, and the
markers, scoped reads, scoped writes, atomic replacement and
never-overwrite-unparseable rules from decision 7 all apply to it unchanged.

`ssh.d/` is removed. `vms.txt` is removed.

### 9. Host discovery reads `ssh_config` and `[[accounts.<name>.machines]]`

*Amended by ADR-011 decision 3: the fleet declarations nest under their
account, and they are optional — a machine's account is discovered from the
API rather than read from a declaration.*

`--all` discovers targets from two sources:

1. `ssh_config` — `Host` blocks, both the operator's hand-written ones and
   the kit's managed ones.
2. `[[accounts.<name>.machines]]` in `config.toml` — the optional,
   per-account declarations.

The kit reconciles them against the provider API. A declared machine that
the API does not know is reported as missing rather than created silently,
and a machine that exists but is not declared is reported as undeclared
rather than ignored. The API is authoritative for existence; the file is
authoritative for intended membership.

The parser must distinguish the operator's hosts from the kit's, because the
kit's `IdentityFile none` at the top of the file is a global default and
every host inherits it — that is intended. A managed host is recognised by
its marker; a hand-written one is not.

### 10. Name collision is checked against the managed blocks

 `create` refuses when a managed block for that name carries a `# machine:`
line naming a different ID:

```
ERROR: 'dev-box' already names a different machine in ssh_config.
       Delete it, or create this machine under another name.
```

A managed block without the `# machine:` line — written by an older build —
is treated as a collision, because overwriting an unknown machine's entry is
the failure the check exists to prevent.

### 11. Undo removes only what the kit wrote

`deploy.sh --uninstall` and `providers/instabox.sh delete` remove the managed
block for that machine, and the marker line with it. The operator's blocks and
the top-level directives stay.

### 12. `~/.ssh` is never read and never written

The kit passes `-F "$SSH_CONFIG_FILE"` to every `ssh` and `scp`, which already
keeps `~/.ssh/config` out of the picture. Three directives, written by the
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

`ssh_known_hosts` is already the kit's own file and is already what managed
hosts use. With the top-level `UserKnownHostsFile` above, it becomes what
*every* host uses. `known_hosts` is not a new file; this is the existing one
under the existing name.

## Consequences

- `~/.config/remote-agent-bootstrap/` holds three files: `config.toml`
  (hand-edited), `ssh_config` (operator's hosts plus the kit's managed
  blocks) and `ssh_known_hosts` (the kit's). `config.env`, `target.env`,
  `ssh.d/` and `vms.txt` are gone.
- **The `set -a` leak is closed.** No script sources the configuration file.
- `python3` ≥ 3.11 becomes a control-machine requirement, checked at startup
  with a message that names the fix.
- `--all` finds managed and hand-written hosts from `ssh_config` and
  `[[accounts.<name>.machines]]`, so the discovery bug in the four scripts
  is fixed by the same change.
- The operator's SSH hosts stay in OpenSSH format, in the kit's directory.
  `ProxyJump`, `Match` and key defaults keep working.
- `[[accounts.<name>.machines]]` is an optional second source of truth
  alongside the InstaBox API. The kit reconciles and reports the difference;
  it never silently creates or deletes to make the file and the API agree.
- An existing setup must be migrated once: `config.env` and `target.env` move
  into `[control]` and `[target]`. The migration is a script that reads both
  old files and writes the new one, and it is run by hand, not automatically.
- ADR-006's `--account work → WORK_INSTABOX_API_KEY` convention is gone.
  Anything that referenced those variables — a script, a shell profile, a
  muscle memory — needs updating to `--account work` or to
  `[accounts.work]`.
- The `~/.ssh` isolation is a real break for existing setups. It is recorded
  in the upgrade notes, not discovered at the first failed `ssh`.
- A token rotation rewrites one block in one file. This is the highest-risk
  write in the kit and needs its own tests: a rotation must not disturb the
  operator's blocks or another machine's block.
- The kit gains a small block-oriented editor: parse, extract, replace, write
  atomically. It replaces the `awk` first-match parsing in
  `refresh_known_host` with a block-scoped one.
- An operator who edits `ssh_config` or `config.toml` by hand while a deploy
  is running is safe: the deploy's write is atomic, and the next deploy
  re-reads the file.

## Alternatives Considered

### Keep `config.env` + `target.env` and add `credentials.d/<account>.env`

Rejected. This is what ADR-006 deferred and what the second provider has now
made current. It adds files rather than removing them, keeps the
prefix convention, and does nothing about the `set -a` leak — the mechanism,
not the layout, is what leaks.

### Keep `config.env` and add a separate `accounts.toml`

Rejected. Two formats, two parsers, and the operator still fills in two
files. It treats the symptom (many accounts) instead of the cause (many
files).

### Move every host, including the operator's personal ones, into `config.toml`

Rejected. `ssh -F` requires OpenSSH's format, and OpenSSH's format has
features TOML cannot express. The operator's personal hosts are the hosts most
likely to need `ProxyJump` and `Match`. Moving them would trade a real
capability for tidiness.

### Make `ssh_config` generated in full from `config.toml`

Rejected for now. It is the logical end state — one file, fully declarative —
but it makes the kit responsible for the operator's personal SSH
configuration, including `ProxyJump` chains and `Match` conditions that the
kit would have to model in TOML and re-render in OpenSSH's dialect. The
operator's blocks stay hand-written; the kit's blocks are generated. Revisit
when the operator wants the kit to manage their own hosts too.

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

### Adopt dcg's whole-file rewrite (`toml::to_string_pretty`)

Rejected. dcg has that path too, and it destroys comments. A configuration
file that a human edits and a tool edits must keep the human's comments. The
surgical path is the correct one, and dcg's own careful code path uses it.

### Adopt dcg's external pack files for credentials

Rejected. dcg can do it because its config holds no secrets. Ours must, and a
separate file per secret would reintroduce exactly the multi-file problem this
ADR exists to remove.

### Keep `~/.ssh` out of scope but allow `IdentityFile` to point into it

Rejected. Decision 12 already decided that `~/.ssh` is never read. The
operator's keys stay where they are and are named explicitly in their own
blocks; the kit's keys live under the kit's directory.

### Leave `~/.ssh` alone

Rejected, by explicit operator instruction. The isolation is cheap to implement
(three directives) and the cost is a one-time key migration.

## Open Questions

1. **Where does the machine declaration come from when a machine is created
   outside the kit?** *Resolved by ADR-011 decision 2: a machine's account is
   discovered from the API, so a console-created sandbox needs no declaration
   and no `--adopt` verb.* A declaration is optional and only pins an account
   or records intent.
2. **Does `[[accounts.<name>.machines]]` carry per-machine settings** —
   `--vcpus`, `--mem-mib`, `--disk-gib`, `--template`? It would let a whole
   environment be declared once and recreated. It also makes the file the
   authority for machine shape, which is a bigger claim than the fleet's
   membership.
3. **Migration ergonomics.** The migration script reads `config.env` and
   `target.env` and writes `config.toml`. Does it also import the existing
   `ssh.d/*.conf` entries into `[[accounts.<name>.machines]]`, or is that a
   separate step?
4. **`status.sh --all` when declarations and `ssh_config` disagree.** Both
   are read; the report must say which is authoritative for what. The API is
   authoritative for existence, the file for intended membership.
5. **Key migration.** The operator moves their keys out of `~/.ssh`. Should
   the kit print the exact commands when it detects a `Host` block with no
   `IdentityFile`? A hint is cheap and the break is silent otherwise.
6. **Ordering.** Should the kit's managed blocks go at the top of the file or
   the bottom? At the top, a managed host's settings are read before any
   operator block that might match the same name. At the bottom, the operator's
   blocks keep priority in ssh's first-match-wins rule. First-match-wins makes
   the bottom the safer choice, but it also means an operator block that names a
   managed machine silently overrides it.
7. **Duplicate names.** An operator block and a managed block with the same
   `Host` name: ssh takes the first. The collision check in decision 10 is
   about the machine ID, not about a duplicate `Host` line. Should the kit
   refuse to write a managed block whose name an operator block already uses?

## Verification

Facts established against the code, against `ssh -G` on this machine
(2026-11-14), and against the Magpie and dcg source trees:

| Fact | Evidence |
|---|---|
| `--all` reads `ssh_config` only | `deploy.sh:129-145`, `status.sh:189-205`, `t3-pair.sh:102-118`, `t3-unpair.sh:97-113` |
| The parser does not follow `Include` | no `ssh.d` reference in any of the four scripts except `deploy.sh:343` (uninstall) |
| `vms.txt` is never written | no `> "$VMS_FILE"` anywhere in the tree; it shadows `ssh_config` when present |
| `write_ssh_entry` replaces the whole file | `providers/instabox.sh:184`, `cat > "$path"` |
| `refresh_known_host` takes the first `HostName` | `providers/instabox.sh:216-218`; demonstrated against a two-host file |
| `set -a` leaks target-plane values | reproducible: sourcing a two-variable file with `set -a` and running a child shell shows both the control-plane and the target-plane values in the child's environment |
| Duplicate TOML tables are a parse error | `tomllib.TOMLDecodeError: Cannot declare ('accounts', 'work') twice` |
| A marked-region replacement preserves everything outside the region | verified on a file with a user table, a user comment, a marked region and a `[target]` table |
| `tomllib` is read-only | no writer; `tomli_w` and `tomlkit` not installed; `Bun.TOML.stringify` drops comments |
| OpenSSH will not read TOML | `ssh -F /tmp/notssh.toml -G somehost` reports `no argument after keyword "[accounts.work]"` |
| `IdentityFile none` removes the `~/.ssh` defaults | `ssh -F t4.conf -G demo` → `identityfile none` |
| A top-level `UserKnownHostsFile` applies to every host | `ssh -F t3.conf -G demo` and `-G other` → the same path |
| `python3` 3.15.2 is present | on the control machine, `tomllib` imports; `Bun.TOML.parse` works as a fallback (`1.4.4`) |
| Magpie marks its own lines and strips only those | `internal/edit/mark.go`, `MarkTag = "magpie: "`, `withoutNotes()` |
| Magpie refuses to overwrite an unparseable file | `internal/provider/provider.go:824-870`, `ErrUnreadable` |
| Magpie keeps a last-good backup | `internal/lastgood/lastgood.go:112`, `Keep()` |
| dcg's surgical edit path | `src/cli.rs:17912`, `src/cli.rs:17923`, `Cargo.toml:44` |
| dcg's atomic write | `src/cli.rs:20998`, `src/cli.rs:21029`, `src/cli.rs:21036` |
| dcg's ownership markers | `src/cli.rs:16649` |
| dcg's whole-file rewrite path | `src/config.rs:5626` |
| dcg holds no secret values in config | live `~/.config/dcg/config.toml` — only pack names match key/token/secret |

To be verified during implementation:

| Check | Expected |
|---|---|
| `create` writes a managed block; operator's blocks unchanged | byte-identical operator region |
| `start` rotates the token | only that machine's block changes |
| `delete` removes the managed block | operator's blocks and the top-level directives survive |
| `snapshot-restore` re-records the host key | the restored host's key, not a neighbour's |
| `--all` lists hand-written and managed hosts | both, from `ssh_config` and `[[accounts.<name>.machines]]` |
| `ssh_config` unparseable | the kit stops, does not write, says which file |
| `config.toml` unparseable | the kit stops, does not write, says which file |
| `ssh -F ssh_config <host>` | resolves with `~/.ssh` unread |
| `--account work` resolves `[accounts.work]` | the key reaches the API routes for that account |
| Migration script reads old files, writes new one | `config.env` + `target.env` → `config.toml`, old files removed |
