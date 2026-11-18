# 04: Give a new machine its declared Secrets as it is created

**What to build:** A sandbox created by the kit comes up already holding the
credentials the operator declared for it. There is no window in which the
machine is running without the Secret it was declared with, and the operator
does not have to run a second command to fix that afterwards.

The value never touches the control machine. The kit sends the *reference* —
the Secret's name and the destination the operator declared — and InstaBox
delivers the value. The kit never sees, stores, prints or logs a value.

**Blocked by:** 03 (Read and preserve the operator's per-machine Secret
references).

**Status:** ready-for-agent

- [ ] The provider's own create verb, used to make a sandbox, sends the
      machine's declared Secret references in the create request.
- [ ] The deploy's provisioning path — the one that creates a machine that does
      not exist before deploying to it — sends the same references in the
      create request.
- [ ] Both create paths build the selection from the same declaration, so they
      cannot disagree.
- [ ] The create request does not also send the ordinary environment
      configuration when a Direct Secret selection is present; the two delivery
      mechanisms do not overlap.
- [ ] The request body contains a Secret's name and destination and never a
      Secret's value.
- [ ] A machine with no declared Secret sends no Secret selection.
- [ ] A dry run shows the selection that would be sent and sends nothing.
- [ ] `scripts/validate.sh` passes.
