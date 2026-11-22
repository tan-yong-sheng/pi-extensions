Status: ready-for-agent
Category: bug

## Agent Brief

**Category:** bug
**Summary:** Make T3 pairing checks reliable when the server is stopped or when running a dry run.

**Current behavior:** Process matching can match the shell performing the check, causing a stopped server to appear active. Separately, dry-run pairing can require a local T3 CLI even though it does not invoke it.

**Desired behavior:** The server check identifies the actual T3 serve process, and a dry run can preview work without requiring local pairing tools.

**Key interfaces:** Pairing preflight, remote T3 process detection, and dry-run control flow.

**Acceptance criteria:**
- [ ] A stopped T3 server is reported stopped by the remote check.
- [ ] Pairing does not skip recovery based on its own check command.
- [ ] Dry-run pairing succeeds without a local T3 CLI.
- [ ] Tests cover stopped, active, and dry-run cases.

**Out of scope:** Changing pairing authorization or link matching.
