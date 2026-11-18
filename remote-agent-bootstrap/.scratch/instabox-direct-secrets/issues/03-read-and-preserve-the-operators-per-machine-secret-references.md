# 03: Read and preserve the operator's per-machine Secret references

**What to build:** The operator declares, in the config file, which existing
InstaBox Org Secrets each machine should receive and where each should land.
The kit reads those declarations, validates them, and leaves them alone.

This ticket delivers the control-machine half: the configuration contract. It
makes the operator's declarations readable and trustworthy, and it proves the
kit's own writers will not destroy them. A declaration that names a Secret
that does not exist yet, or that names an environment variable the machine
reserves, or that points outside the machine's home directory, fails with a
message that names the problem — before any request reaches the provider.

**Blocked by:** 01 (Bring the secret-delivery ADRs onto the implementation
branch).

**Status:** ready-for-agent

- [ ] The references are read from a machine-keyed table in the account's
      configuration, outside the region the kit's writers manage, and the
      reader returns the references for one named machine and none for a
      machine that is not named.
- [ ] The reader returns an empty list for an account with no declarations,
      and it still reads references for a machine that does not exist, so that
      the kit can report them as inert rather than guess.
- [ ] A reference with no Secret name is refused.
- [ ] A reference with neither an environment destination nor a file
      destination is refused.
- [ ] An environment name that does not match the required pattern is refused.
- [ ] An environment name that the machine reserves, or that carries a
      reserved prefix, is refused.
- [ ] A file path that contains a parent-directory component, or that is not
      home-relative, is refused.
- [ ] Every refusal names the machine, the Secret and the rule that was
      broken, in a message the operator can act on.
- [ ] The machine writer, run against a configuration carrying a reference
      table, leaves that table byte-identical when it adds a machine.
- [ ] The machine writer leaves that table byte-identical when it removes a
      machine.
- [ ] The account writer leaves that table byte-identical when it rewrites the
      account's key.
- [ ] The operator's own tables, and the machine declarations, are intact after
      each of those three writer operations.
- [ ] A dry run reports which Secrets would be selected for each machine and
      which would be removed, and changes nothing.
- [ ] `scripts/validate.sh` passes.
