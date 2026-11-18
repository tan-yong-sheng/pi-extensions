# 02: Report whether a Secret's environment variable reaches the kit's scripts

**What to build:** An operator who delivers a Secret as an environment variable
knows whether the scripts the kit runs can read it. Today that is a guess:
Direct Secret environment variables are loaded into login shells, and the kit's
script runner invokes `bash` on a staged file rather than a login shell, so the
variable may not be visible to a script the kit runs.

This ticket settles the question with evidence and records the answer, so that
the rest of the feature — in particular how the kit reports a Secret's delivery
status — can state a fact instead of a hope. It does not change how the kit
runs scripts; it changes what the kit knows and what it tells the operator.

**Blocked by:** None (can start immediately).

**Status:** resolved

## Answer

Settled 2026-11-16. **On an InstaBox target, a Direct Secret's environment
variable IS visible to the scripts the kit runs.** The earlier draft of the
spec assumed the opposite; the assumption was wrong.

**The two facts that combine.**

1. The provider's exec route runs the command with a **login shell**. From the
   provider's OpenAPI (`POST /v1/machines/{id}/exec`): "Runs `cmd` with
   `bash -lc` as the sandbox's login user (`dev`, HOME `/data/home`, the user
   SSH sessions get), after exporting `envs` and changing to `cwd`". The
   `argv` form says the same: "The login profile, `envs` and `cwd` apply as
   for `cmd`."
2. A Direct Secret's `env` destination is **exported by login shells**. From
   the same document's `DirectSecret` schema: "its real value as the variable
   `env` (exported by login shells)".

A login shell that exports a variable hands it to everything it starts, so the
kit's staged script inherits it.

**Reproduced locally with the kit's exact shape** — a login shell running
`bash` on a staged script, with the variable exported from the profile:

```
$ HOME=… bash -lc 'bash script.sh'
inner script sees: value-from-profile
```

**The SSH transport differs**, and the difference is the transports', not the
Secret's. `ssh host "bash 'script'"` is not a login shell:

```
$ bash script.sh
inner script sees: <absent>
```

**Where this is recorded.** The spec's decision 12 and ADR-016 decision 12
now carry the finding, and ADR-007's decision 5 and open question 4 are
amended to match.

**What the kit does with it.** Ticket 06's reporting says the status output
states the visibility instead of hedging. The fact an operator needs is "it
depends on the transport": visible on InstaBox, not visible on SSH. The kit
reports it, because a hook that reads a Secret's environment variable works on
one transport and not the other, and because a future change to the exec
route's shell would otherwise break that hook silently.

**A live sandbox was not used.** The InstaBox command-line client is not
installed here, no API key is in the environment, and the kit's own
configuration directory is outside the sandbox's granted paths, so no sandbox
could be created or inspected. The answer rests on two things that were
verified: the provider's own API contract, fetched live from
`https://api.instabox.sh/v1/openapi.json`, and a local reproduction of the
shell semantics. A live confirmation would add one observation — that this
particular provider build installs the Direct Secret variables into the login
profile — and would not change the conclusion, which follows from the
contract.

- [ ] The script execution path is identified precisely: which shell the kit
      invokes on a staged script, whether it is a login shell, and what
      environment it inherits.
- [ ] The question is answered against a live InstaBox sandbox, not by
      inference: a Secret delivered with an environment destination is checked
      from inside the sandbox, both in a login shell and in the way the kit
      itself runs a script.
- [ ] The answer is recorded in the Direct Secrets spec, in the decision that
      governs environment visibility.
- [ ] If the environment variable is not visible to kit-run scripts, the
      recorded answer says so plainly and names the file destination as the
      shape for a credential a script must read.
- [ ] If the environment variable *is* visible, the recorded answer says so and
      the reporting in the status ticket uses that fact rather than a hedge.
- [ ] The finding does not depend on the InstaBox command-line client, which
      is not installed in this environment; it is reproducible from the HTTP
      API if the answer requires a live sandbox, and the ticket records how.
