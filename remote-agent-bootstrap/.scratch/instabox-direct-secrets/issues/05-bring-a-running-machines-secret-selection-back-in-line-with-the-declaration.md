# 05: Bring a running machine's Secret selection back in line with the declaration

**What to build:** A deploy makes a machine's Secret selection match the
operator's declaration, every time. A Secret the operator added reaches the
machine. A Secret the operator removed stops being delivered. A Secret the
operator rotated in InstaBox is re-delivered, so a rotation does not mean
rebuilding the sandbox.

This is the reconcile step. It runs on every deploy, not only on create,
because the provider's update route replaces the supplied selection wholesale
and leaves an omitted field unchanged: a machine whose declaration has become
empty must be actively cleared, or a removed Secret keeps being delivered
forever. A machine that declares nothing and has nothing selected is left
alone — there is nothing to change.

The step belongs to the InstaBox transport, behind the transport seam. The
deploy script carries no provider branch for it, and the SSH transport gains
no provider-shaped work.

**Blocked by:** 03 (Read and preserve the operator's per-machine Secret
references).

**Status:** ready-for-agent

- [ ] The reconcile step runs on every deploy, once the target is ready and
      running, and before any component is installed.
- [ ] The reconcile step lives behind the transport seam. The deploy script
      has no provider branch for it, and the SSH transport gains no
      provider-shaped work.
- [ ] The selection request replaces the machine's selection in full: one
      entry per declared reference, each with the destination the operator
      declared.
- [ ] A machine that declares nothing and has a selection is actively cleared
      with an empty list.
- [ ] A machine that declares nothing and has no selection issues no request.
- [ ] Running the deploy twice against the same declaration leaves the same
      selection.
- [ ] After the selection is applied, the provider is asked to re-deliver the
      machine's managed Secrets into the running sandbox, so a value rotated in
      InstaBox reaches a machine that is already up. The request carries no
      body.
- [ ] A Secret the provider rejects fails the deploy with a message naming the
      Secret, the machine, and which of the three reasons applies: the Secret
      does not exist, it exists with a delivery mode the declaration cannot
      use, or it belongs to another org.
- [ ] The kit does not prompt, and does not skip a rejected Secret silently.
- [ ] A delivery the provider reports as pending does not fail the deploy; the
      step reports the provider's status rather than claiming a success it
      cannot verify.
- [ ] The request body contains a Secret's name and destination and never a
      Secret's value.
- [ ] `scripts/validate.sh` passes.
