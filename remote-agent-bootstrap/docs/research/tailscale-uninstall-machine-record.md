# Why uninstall left a Tailscale machine record

## Findings

Two separate mechanisms explain the observation:

1. **The remote uninstall may not have reached the machine.** The recorded investigation found both `work-box-01` and `work-box-02` offline, and the InstaBox provider reported expired API credentials. In `deploy.sh`, remote teardown is run only after the target is reachable. If it is not, the script reports that it cannot reach the target and continues with local cleanup. Therefore, local link cleanup does not prove that remote Tailscale cleanup ran.
2. **The teardown is deliberately conditional, and it does not uninstall the package.** `scripts/teardown.sh` calls `tailscale logout` and disables `tailscaled` only when `~/.rb-installed-tailscale` exists. `scripts/tailscale.sh` creates that marker only when this deploy installs Tailscale because it was absent. With the marker, teardown logs out and stops the service but leaves the installed Tailscale package and binaries on disk. Without the marker, it skips Tailscale cleanup entirely to preserve a pre-existing install.
3. **A regular machine can remain in the Tailscale admin list after client uninstall.** Tailscale says devices remain in the Machines page until removed. Its removal guide explicitly says uninstalling the client without a removal action does not remove the device from the tailnet. Removing it from the Machines page (or through the Tailscale API) is the supported way to remove the record and revoke its node key.
4. **`logout` and admin removal are not interchangeable for every node.** Tailscale documents immediate self-removal via `tailscale logout` for *ephemeral* devices. That behavior is specific to ephemeral nodes; the documented general device-removal flow is an admin action. This kit's auth-key deployment does not set up an ephemeral node, so the safe expectation is that logout stops the node from reconnecting but may leave its machine record for admin removal.

## What the available run evidence establishes

The prior verification successfully deployed and uninstalled `work-box-02`, then compared the post-uninstall remote snapshot to its pre-deploy snapshot. That proves removal of the measured deployment files and services on that host; it does not prove that Tailscale's control-plane machine record was deleted.

The later status checks found both hosts offline. The investigation also established that the attempted live uninstall was not performed on `work-box-01`; it was not reachable with the expired provider credentials. So the record cannot be attributed to a successful remote `tailscale logout` on `work-box-01`.

The local script behavior is directly visible in `deploy.sh` (`uninstall_host`) and `scripts/teardown.sh` (Tailscale step). The Tailscale admin record is outside the local filesystem snapshot and is not removed by `tailscale serve ... off`; that command only turns off the Serve mapping.

## Recommended cleanup

- To remove an existing machine record now, use **Machines → machine menu → Remove** in the Tailscale admin console, or Tailscale's documented API, as an authorized tailnet admin.
- To run the current remote Tailscale cleanup, restore InstaBox access and run `./uninstall.sh <target>`. With the marker, it logs out and disables the service, but does not uninstall the package. Without the marker, it leaves Tailscale alone.
- A follow-up change should uninstall the package when the marker proves this kit installed it. For unmarked legacy installs, retain the current preserve-by-default behavior or add an explicit opt-in. Do not automatically remove Tailscale that may predate this kit.

## Sources

- Tailscale, [Remove a device](https://tailscale.com/docs/features/access-control/device-management/how-to/remove): an admin can remove a machine through the Machines page or API; removing a device immediately drops its tailnet connection; uninstalling the client without a removal action does not remove the device from the tailnet.
- Tailscale, [Ephemeral nodes](https://tailscale.com/docs/features/ephemeral-nodes): regular nodes remain in the admin console until removed; an ephemeral device can remove itself immediately by running `tailscale logout`.
- Repository implementation: `deploy.sh` (`uninstall_host`), `scripts/tailscale.sh` (ownership marker creation), `scripts/teardown.sh` (marker-gated logout and service disable), and `scripts/t3-unpair.sh` (turns off Tailscale Serve only).
