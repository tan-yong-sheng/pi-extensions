# 01: Bring the secret-delivery ADRs onto the implementation branch

**What to build:** The branch that implements the configuration and secret-delivery
decisions is also the branch that records them. The ADR set that governs this
area — local config and accounts, secret delivery, configuration layout, and
account resolution — moves from the docs branch onto this branch, and the
secret-delivery ADR is amended so that it no longer says Org Secrets are
blocked. A reader of this branch finds the governing decisions next to the code
that implements them, and finds them saying what the kit actually does.

The amendment is the substantive part. The current ADR concludes that Org
Secrets cannot be used by the kit because writing values needs a scope the
kit's key does not have. That conclusion was right about *writing values* and
wrong about *selecting* them: a machine selection needs only the machine-write
scope, and reading delivery status needs only the machine-read scope. The
amended ADR separates the two, names Direct Secrets as the mechanism, and
records the decision not to implement proxy delivery.

**Blocked by:** None (can start immediately).

**Status:** resolved

## Answer

Done on 2026-11-16, on `feat/remote-agent-bootstrap-minimal`.

ADR-006, ADR-007, ADR-009 and ADR-011 moved onto this branch. ADR-007 is
amended: its 2026-11-14 conclusion that Org Secrets were unavailable to the
kit was right about writing values and wrong about selecting them, and the
amendment says so explicitly, in the Status line and in three places in the
decision text that would otherwise have contradicted it.

- **ADR-007** now separates the two operations and their scopes, records that
  proxy delivery is not implemented and why, and records that the kit never
  creates or rotates a Secret value. Its decision 2 carries the note that the
  target plane is not built, and that the credentials the kit actually
  delivers come from `[control]` and are staged over the transport — which is
  what the implementation does, not what the 2026-11-14 decision assumed
  (`create --env-file` was never built).
- **ADR-016** is new, and records the Direct Secrets design: the machine-keyed
  reference table outside the managed region, the reconciliation rule, the
  validation rules, the status surface, the preflight check, and the decision
  to leave the target plane unbuilt.
- **ADR-006, ADR-009, ADR-011** move with their Status lines changed from
  "Proposed, no implementation yet" to "Accepted, implemented on this branch",
  and each records what implements it. Their decision text is unchanged.
- **AGENTS.md** now lists every ADR as a link, with ADR-006, ADR-007, ADR-009
  and ADR-011 moved out of the "designed but not implemented" table and out of
  the "read them on the `docs/secrets-hooks-spec` branch" instruction.

`scripts/validate.sh` passes.

One thing that did not move: `docs/ADR-008-lifecycle-hooks.md` and
`docs/SPEC-secrets-and-hooks.md` stay on the docs branch. ADR-008 governs
lifecycle hooks, which are not implemented here, and its uncommitted
reconciliation on the docs branch is still work in progress there.

- [ ] ADR-006 (local config and accounts), ADR-007 (secret delivery), ADR-009
      (configuration layout) and ADR-011 (account resolution) are present on
      this branch, with their content unchanged except where noted below.
- [ ] ADR-007's blocked-on-Org-Secrets conclusion is replaced by a decision
      that separates creating a Secret value from selecting an existing Secret,
      and names which scope each requires.
- [ ] ADR-007 records that proxy Secret delivery is not implemented, and the
      reason: proxy delivery substitutes a placeholder into HTTPS port 443
      request headers, so it cannot carry a credential used in a request body,
      a credential sent over plain HTTP to a private address, or a credential
      used in request signing.
- [ ] ADR-007 records that the kit never creates, replaces or rotates a Secret
      value; the operator does that in InstaBox.
- [ ] A new ADR records the secret-delivery design decided by the Direct
      Secrets spec: the machine-keyed reference table, the reconciliation
      rule, and the fact that the target plane is not built.
- [ ] The ADR index in `AGENTS.md` lists every ADR as implemented rather than
      as designed-but-not-implemented, and no longer points readers at another
      branch for these decisions.
- [ ] `scripts/validate.sh` passes.
