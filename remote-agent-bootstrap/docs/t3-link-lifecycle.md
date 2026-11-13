# T3 Link Lifecycle Contract

> **For the agent that deletes remote instances** (Instabox API, cloud
> provider teardown, or any other destroy path).

This is the interface between "a remote machine was destroyed" and "the local
machine forgets it". It exists so that a deleted machine never leaves a
zombie entry in the operator's T3 Code.

## The problem

A T3 Code link is two-sided:

- The **remote** runs a T3 Code server (`t3code` systemd user service),
  published over Tailscale Serve.
- The **local** machine holds a link record (in the T3 Code database) and a
  credential for it.

Destroying the remote removes the server but not the local record. The
operator's T3 Code then keeps a listed environment that can never answer, and
every agent call to it fails with a connection error.

So: **destroying the machine and forgetting the link are one operation.**

## The interface

```bash
./t3-unpair.sh --host <ssh-alias>
```

That is the whole contract. Run it **before** destroying the machine if the
machine is still reachable, or **after** it if the machine is already gone.
Both work, and both are safe to run twice.

| Situation | What to run |
|---|---|
| Machine still alive, about to be destroyed | `./t3-unpair.sh --host <alias>` |
| Machine already destroyed | `./t3-unpair.sh --host <alias>` (same command) |
| Many machines destroyed at once | `./t3-unpair.sh` (fleet) |
| Alias of the destroyed machine is unknown | `./t3-unpair.sh --prune-dead` |
| Only want to see what would happen | add `--dry-run` |

## Rules for the destroy agent

1. **Do the unpair.** Call `t3-unpair.sh --host <alias>` for each instance
   you destroy. Do not skip it because the instance is "obviously gone" —
   the script handles that case, and the local link is the thing that
   actually needs cleaning.
2. **Do not depend on it succeeding.** The unlink is best-effort. If it
   fails, still destroy the instance. Report the failure so a human can
   finish with `--prune-dead`.
3. **Never let unpairing gate destruction.** A machine must not survive
   because a cleanup step hiccuped.
4. **Use `--prune-dead` as the repair path.** When an alias is unknown (the
   instance record was lost, or several were destroyed together), run
   `./t3-unpair.sh --prune-dead` to drop every link whose peer is
   `unreachable` or `expired`.

## How it resolves the link

The peer is usually already gone, so the script cannot ask it anything. It
matches on what the local database kept when the link was made:

- the environment's stored **label**, and
- the **host component** of the stored URL.

A Tailscale URL is `https://<alias>.<tailnet>.ts.net`, so the alias is a
hostname component. This works even after the peer is deleted, because the
record and its URLs are local.

Pruning keys off `status` (`reachable` / `unreachable` / `expired`), not
`lastError`: `lastError` records the outcome of the last call and stays set on
a link that has since recovered.

## See also

- `docs/ADR-002-symmetric-t3-lifecycle.md` — the decision and its rationale
- `t3-pair.sh` — the pairing side of the same lifecycle
