# Cubic review triage

Source: Cubic review attached to PR #128, re-derived against branch head 593fe6c. Findings are grouped by root cause; repeated occurrences do not create duplicate tickets.

## Triage result

The review contains 146 findings: 21 P1, 121 P2, and 4 P3. Re-derivation classified 18 P1 as live, one partial, and two fixed. Among P2/P3 occurrences, 20 are live, 7 partial, 68 fixed, 28 stale or moot, and 2 unclear. Related live findings are combined into agent-ready briefs below; occurrences already covered by a brief are not duplicated.

The earlier review uses old line numbers and some superseded commands. The classifications apply to the code at 593fe6c. The two unclear findings are not promoted to actionable tickets.

## Agent-ready briefs

- [provider validation](issues/01-provider-validation.md)
- [transport resolution failure](issues/02-transport-resolution-failure.md)
- [gateway URL](issues/03-gateway-url.md)
- [T3 listener binding](issues/04-t3-listener-bind.md)
- [pairing material in docs](issues/05-pairing-material-in-docs.md)
- [Node-only extension dependencies](issues/06-node-only-extension-deps.md)
- [scp port option](issues/07-scp-port-option.md)
- [InstaBox readiness](issues/08-instanbox-readiness.md)
- [InstaBox exit status](issues/09-instanbox-exit-status.md)
- [teardown ownership](issues/10-teardown-ownership.md)
- [T3 unpair identity](issues/11-t3-unpair-stable-id.md)
- [uninstall without provisioning](issues/12-uninstall-no-create.md)
- [API outage versus empty fleet](issues/13-api-outage-vs-empty-fleet.md)
- [managed-region input validation](issues/14-managed-region-input-validation.md)
- [provider replacement atomicity](issues/15-provider-replacement-atomicity.md)
- [archive sync pruning](issues/16-archive-sync-prune.md)
- [T3 service state](issues/17-t3-service-state.md)
- [T3 pairing probe](issues/18-t3-pairing-probe.md)
- [SSH Include semantics](issues/19-ssh-include-semantics.md)
- [SSH config edit ownership](issues/20-sshconfig-edit-ownership.md)
- [component parity duplicates](issues/21-component-parity-duplicates.md)
- [validation temporary file](issues/22-validation-tempfile.md)
- [target display port](issues/23-target-display-port.md)
- [status probe accuracy](issues/24-status-probe-accuracy.md)
- [pairing hostname validation](issues/25-pairing-tailnet-host-validation.md)
- [test assertion quality](issues/26-test-assertion-quality.md)

P1 findings fixed before or during this branch work: InstaBox stdin staging and TOML account discovery for machine start/stop. P2/P3 findings classified fixed or stale are not listed as new work.
