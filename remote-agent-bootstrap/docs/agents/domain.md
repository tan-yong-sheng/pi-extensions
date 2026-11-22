# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`docs/ADR-*.md`** — the kit's architecture decision records. This repo
  keeps them flat in `docs/`, named `ADR-NNN-<slug>.md`, with a `## Status`
  section near the top. Read the ADRs that touch the area you are about to
  work in, and check each one's status line before relying on it.
- **`docs/SPEC-minimal-remote-agent-bootstrap.md`** — the surface the kit
  implements. Read it when changing what a script does for the operator.
- **`PLAN.md`** — the roadmap: what the kit is being changed to do next, in
  order, and why. Read it before proposing work; it is where a change
  already in flight is described.
- **`GLOSSARY.md`** at the repo root — does not exist yet. If the
  `/domain-modeling` skill creates it, read it and use its vocabulary.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## The kit's vocabulary

The kit's terms of art are defined by its ADRs and spec, not by a glossary
file. The ones that carry the most weight:

- **component** — one installable thing the deploy installs and `status.sh`
  reports. The set is `lib/components.tsv`, and the parity rule is enforced
  by `scripts/check-components.sh`. See ADR-003 and ADR-005.
- **group** — the top-level product area a component belongs to. Every
  component is in exactly one group, and every group has a drill-down.
  See ADR-005.
- **target** — the machine the kit acts on: a bare SSH host name
  (read from ssh_config) or `instabox:<machine>`. See ADR-002 and ADR-013.
- **transport** — the seam that reaches a target: `lib/transport.sh` over
  `lib/ssh.sh` and `lib/instabox.sh`. See ADR-002.
- **account** — a named set of provider credentials; it names its
  `provider` and carries a provider-independent `api_key`. See ADR-012.
- **pairing** — the two-sided T3 link: the target half in
  `scripts/t3-pair.sh` and `scripts/t3-unpair.sh`, the control half in
  `lib/t3.sh`. See ADR-004.

## File structure

Single-context repo:

```
/
├── AGENTS.md
├── PLAN.md
├── docs/
│   ├── ADR-001-minimal-rewrite.md
│   ├── ...
│   ├── ADR-015-preflight-validates-credentials.md
│   ├── SPEC-minimal-remote-agent-bootstrap.md
│   └── agents/          ← the tracker and triage configuration
└── .scratch/<feature>/  ← specs and tickets (see issue-tracker.md)
```

## Use the glossary's vocabulary

When your output names a domain concept (in a spec title, a ticket title, a refactor proposal, a hypothesis, a test name), use the term as defined above and in `docs/`. Don't drift to synonyms the ADRs explicitly avoid.

If the concept you need isn't defined yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-014 (config.toml is the only prerequisite), but worth reopening because…_

Check the ADR's `## Status` line first: some are designed but not yet
implemented, and some are amended. `AGENTS.md` lists which ADRs exist,
which are implemented, and which live on the `docs/secrets-hooks-spec`
branch but not yet here.
