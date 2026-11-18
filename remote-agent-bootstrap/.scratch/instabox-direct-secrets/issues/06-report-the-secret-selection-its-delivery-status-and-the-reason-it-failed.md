# 06: Report the Secret selection, its delivery status, and the reason it failed

**What to build:** The operator can see what the kit selected for a machine and
what the provider says about delivery, without seeing a value. When a Secret
cannot be selected, the operator gets a message that tells them whether to fix
their key, fix their declaration, or fix their Secret — before a machine is
created and billed.

The reporting goes in the provider's existing listing surface, not in a new
status group. The kit's status output is organised by product group and every
group has a drill-down enforced by the component-parity check; Secrets are
neither a component nor a product area, so a new group would be a new concept
in the status surface for something that is a provider concern.

**Blocked by:** 02 (Report whether a Secret's environment variable reaches the
kit's scripts), 03 (Read and preserve the operator's per-machine Secret
references), 05 (Bring a running machine's Secret selection back in line with
the declaration).

**Status:** ready-for-agent

- [ ] The provider's listing verb reports, per machine, the names of the
      selected Secrets and the provider's delivery status for each.
- [ ] The status surface gains no new group and no new drill-down; the
      component-parity check still passes unchanged.
- [ ] A selection the provider reports as not delivered is mentioned in the
      listing output, so the operator finds out before the workload does.
- [ ] The reported delivery status uses the environment-visibility finding
      from ticket 02: the output states whether a Secret's environment variable
      is visible to the scripts the kit runs, and does not hedge if the finding
      is settled.
- [ ] No output, and no request the kit makes, contains a Secret's value.
- [ ] An account whose key cannot select Secrets fails with a message that
      says the key lacks the scope, and does not silently select nothing.
- [ ] A deploy that will select a Secret that does not exist fails in the
      preflight, before any machine is created, with a message naming the
      Secret and the machine.
- [ ] If the org's Secret list cannot be read, the preflight does not fail the
      deploy: an unreadable list is not proof of a missing Secret, and the
      selection step reports the problem.
- [ ] A reference to a machine that does not exist is reported as inert rather
      than deleted.
- [ ] The operator can tell whether their account can create Secret values at
      all, so they know whether to create the value in InstaBox by hand.
- [ ] `scripts/validate.sh` passes.
