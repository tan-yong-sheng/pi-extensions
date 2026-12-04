# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub's security advisory
form for this repository:

https://github.com/tan-yong-sheng/pi-extensions/security/advisories/new

Include the affected file, the extension or script involved, and how to
reproduce it. Expect an acknowledgement within a few days.

Do not open a public issue for a vulnerability.

## What these extensions can reach

Extensions in this repository run inside the Pi process with the permissions
of the user who started Pi. An extension can read prompts, files, and
credentials that the user can read. Two consequences:

- `extensions/protected-paths.ts` ships with a deny list of well-known secret
  locations (`~/.ssh`, `~/.aws`, `~/.pi/agent/auth.json`, and similar). Audit
  that list before running it, and extend it for the credentials you hold.
- Every extension in this repository is maintained here and reviewed as part
  of it. Review the source of any extension you copy in.

## Secret hygiene

- The repository's own history has been rewritten to remove leaked keys and
  machine-identifying values. Do not reintroduce them.
- CI scans the working tree for secrets; the local pre-commit and pre-push
  hooks scan staged and working-tree content with the same tool.
- Never commit credentials, tokens, personal API endpoints, or machine
  identifiers. Keep machine-specific values in your local Pi settings, not in
  the tracked `settings.json`.
