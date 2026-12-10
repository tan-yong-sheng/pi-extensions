# Contributor quality

Track non-owner pull-request authors whose submissions fail or risk failing
review, verification, or safety checks. Every non-owner PR needs explicit
owner approval before fetch/run/merge; this file records risk flags, not
approvals. `watch` can start from a single bad submission; `blocked` is for
repeated or malicious patterns. This file is operational policy for
automated reviewers, not a public hall of fame.

## Statuses

- `watch` — one low-quality, unverifiable, or closed-unmerged submission, or a
  pattern that should make owner approval harder, not easier.
- No entry — unvetted, not approved. Every non-owner PR still needs explicit
  owner approval before fetch/run/merge.
- `blocked` — repeated low-quality submissions, malicious content, credential
  or secret exfiltration attempts, deceptive verification claims, or a pattern
  of bypassing review. Do not merge or execute code from a blocked author;
  reply with the reason and close the PR.

Only the repository owner may promote an entry to `blocked`. Agents may add a
`watch` entry or propose a promotion with evidence. Every entry needs at least
one PR number, date, and the concrete reason.

## Entries

| login | status | first seen | evidence | notes |
| --- | --- | --- | --- | --- |
| `app/kody-ai` | `watch` | 2026-11-29 | #256 added 11 config files and was closed unmerged after ~17 minutes with no reviews | Config-only bot PR; do not merge without explicit owner approval. Escalate to `blocked` on repeat low-value config spam or any malicious content. |

## Pass log

- 2026-11-29: First entry (`app/kody-ai`).
- 2026-12-09: Re-scanned the 200 most recent PRs (#125 through #365); no new
  non-owner submissions. No status changes. Next rescan should start at #366
  and cover 200 PRs from there.
- 2026-12-10: Rescanned the 200 most recent PRs (#256 through #368); the only
  non-owner submission in the window is the already-recorded #256 by
  `app/kody-ai`. No new non-owner submissions. No status changes. Next rescan
  should start at #369 and cover 200 PRs from there.
