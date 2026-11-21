# Issue tracker: Local Markdown

Issues and specs for this repo live as markdown files in `.scratch/`.

This is a deliberate choice for the kit: its specifications are versioned
documents reviewed in the same pull request as the code that implements
them (`PLAN.md`, `docs/SPEC-minimal-remote-agent-bootstrap.md`, and the
ADRs in `docs/`). An issue on the parent repository's tracker would be the
only artifact in the kit's life that is not a file in the kit.

This file configures the kit only. The parent repository has its own
tracker configuration for its extensions; run the skills with the working
directory set to `remote-agent-bootstrap/` so this file is the one read.

## Conventions

- One feature per directory: `.scratch/<feature-slug>/`
- The spec is `.scratch/<feature-slug>/spec.md`
- Implementation issues are one file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01`, never a single combined tickets file
- Triage state is recorded as a `Status:` line near the top of each issue file (see `triage-labels.md` for the role strings)
- Comments and conversation history append to the bottom of the file under a `## Comments` heading

## These files are versioned

`.scratch/` is **not** gitignored. The parent repository's `.gitignore` is
an allowlist that opts the whole `remote-agent-bootstrap/` tree in, so a
spec written under `.scratch/` is committed and reviewed like an ADR.

Keep it that way: a ticket that closes leaves a record of what was decided
and why, in the same history as the code.

## When a skill says "publish to the issue tracker"

Create a new file under `.scratch/<feature-slug>/` (creating the directory if needed).

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path or the issue number directly.

## Links inside `.scratch/` are checked

`scripts/check-links.py` walks the whole kit and `scripts/validate.sh` runs
it, so a relative markdown link whose target ends in `.md` and points at a
file that does not exist fails the kit's gate (links to other file types
are not checked). Point `.md` links at files that exist.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a file with one **child** file per ticket.

- **Map**: `.scratch/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `.scratch/<effort>/issues/NN-<slug>.md`, numbered from `01`, with the question in the body. A `Type:` line records the ticket type (`research`/`prototype`/`grilling`/`task`); a `Status:` line records `claimed`/`resolved`.
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: scan `.scratch/<effort>/issues/` for files that are open, unblocked, and unclaimed; first by number wins.
- **Claim**: set `Status: claimed` and save before any work.
- **Resolve**: append the answer under an `## Answer` heading, set `Status: resolved`, then append a context pointer (gist + link) to the map's Decisions-so-far in `map.md`.
