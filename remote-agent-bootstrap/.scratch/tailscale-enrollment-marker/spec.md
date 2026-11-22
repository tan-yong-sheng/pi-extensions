# Track Tailscale enrollment separately from installation

Status: ready-for-agent
Category: bug

## Problem Statement

The deployment kit tracks whether it installed the Tailscale binary, but it does not track whether it enrolled a Tailscale client that was already installed. Teardown therefore skips logout on a preinstalled client that the kit enrolled, leaving the machine in the tailnet after uninstall. At the same time, a client that was already connected before deployment must remain untouched.

## Solution

Add a dedicated enrollment marker at `~/.rb-enrolled-tailscale`. Create it only after this deployment successfully enrolls a client that was not already connected. During teardown, use this marker to decide whether to log out, independently of the existing installation marker. Preserve the enrollment marker when `--keep-tailscale` is selected; otherwise remove it only after logout succeeds, retaining it when logout fails so a later teardown can retry.

The existing `~/.rb-installed-tailscale` continues to describe binary ownership. It must not be used as evidence that the kit enrolled the client.

## User Stories

1. As an operator using a base image with Tailscale preinstalled, I want the kit to record when it enrolls that client, so uninstall can log it out.
2. As an operator whose Tailscale client was already connected before deployment, I want uninstall to preserve that connection.
3. As an operator deploying a host where the kit installs and enrolls Tailscale, I want teardown to use installation and enrollment ownership independently.
4. As an operator using `--keep-tailscale`, I want teardown to preserve the enrollment state and its ownership marker for a later cleanup.
5. As an operator whose Tailscale login fails, I want the kit to avoid recording a successful enrollment.
6. As an operator rerunning deployment on an already enrolled host, I want the operation to remain idempotent and not change ownership of a connection that predates this deployment.

## Implementation Decisions

- Add `~/.rb-enrolled-tailscale` as an ownership marker separate from `~/.rb-installed-tailscale`.
- The Tailscale component checks connection state before attempting login. If the client is already connected, it does not create an enrollment marker.
- The component creates the enrollment marker only after a login attempt succeeds and the postcondition confirms the client has a Tailscale IP.
- Teardown logs out when the enrollment marker exists, regardless of whether the binary was installed by the kit.
- The installation marker continues to control cleanup of the Tailscale binary and service. This spec does not change package removal behavior.
- `--keep-tailscale` skips logout and retains both ownership markers.
- Marker writes and removal follow the kit's existing marker conventions and are safe to repeat.
- A failed logout remains a teardown failure; the marker is retained so a later teardown can retry.

## Testing Decisions

- Extend the existing Tailscale component tests with behavior-focused cases using the current fake CLI and isolated HOME directory.
- Add teardown cases for the independent combinations of installed/not-installed and enrolled/not-enrolled.
- Assert observable behavior: whether `tailscale up`, `tailscale logout`, service disablement, and marker removal occur.
- Test that a failed login creates no enrollment marker, and that a failed logout retains it.
- Test that an already-connected client creates no marker and is not logged out later.
- Use temporary fixtures only; tests must not contact the real Tailscale service.

## Out of Scope

- Removing machine records from the Tailscale admin console or calling its API.
- Uninstalling the Tailscale package when the kit installed it; that is a separate teardown gap.
- Logging out of a Tailscale session that was already connected before the kit ran.
- Changing Tailscale Serve cleanup or T3 unpair behavior.

## Further Notes

The marker records ownership of an enrollment action, not the presence of a Tailscale binary or the current connection state. An enrollment marker can support `tailscale logout`; it does not guarantee that an expired machine record disappears from the admin console.

A host deployed before this marker existed has no enrollment record. The kit
must not infer one from a connected client, because that connection may
predate the deploy. For a host the kit enrolled before this change, the
operator records ownership once with `touch ~/.rb-enrolled-tailscale`
before uninstall.
