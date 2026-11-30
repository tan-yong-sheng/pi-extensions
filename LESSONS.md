<!-- reviewed-through: 95e6806 (2026-11-30 19:15 +0800) -->

# Lessons

What recent merged work got wrong here, and the rule that would have caught it.

Each lesson is one rule, then the evidence, then the days it was seen. A lesson
seen on **3 or more distinct days** moves into a rule file
(`extensions/CODING_STANDARDS.md`) and is checked from then on. The days
matter, not the commits: one bad afternoon is not a pattern.

This file is loaded by the weekly review skill and by anything that wants the
history. Keep it lean. Promote first, trim second.

## Windows reviewed

- 2026-11-20 → 2026-11-29: 60 commits, 12 merges. One guard (pr-merge-guard)
  merged in four rounds on a single day; peer addressing was spread across
  three features and each merge forced the previous one to be re-derived.
- 2026-11-23 -> 2026-11-30 (one-off, 7 days): 108 merged PRs, 226 commits,
  71 touching extensions/ code. 18 of the 71 took a same-area fix within two
  hours and 36 within three days; 34 had no review. Two merges went in with
  the bot's findings open (#202: review 11:20:16Z, merge 11:20:44Z; #258,
  fixed 51 minutes later in #261) and one with no review at all (#196, four
  defects fixed three days later in #285). Review status did not predict
  rework: 59% reviewed vs 41% unreviewed.

## Rules that came out of it

**A second reader with no stake finds what the author cannot.**
- fa4eba4: the open-code-review pass found the OCR bypass route and the
  `f/F` boolean that the author had not looked at.
- Done right: 2dde3e3 named the surfaces it intercepts before merging them.
- Seen 1× (2026-11-28).

**Verification evidence is distilled before it lands in git, not after.**
- `verify-102/evidence/` carried ~24 MB of tracked raw `*-session.out` /
  `*.jsonl` PTY-and-event streams. The loop pass replaced them with
  `evidence/distilled/*.json` projections plus the existing
  `*-extracted.json` summaries (~300 KB total) and gitignored the raw
  streams, which `session.py` + `extract.py` regenerate.
- Rule for the next `verify-*` dir: raw captures are never tracked; only
  distilled digests and extracted summaries are.
- Seen 1× (2026-11-29).

**A digest that drops the cited fact is not a digest.**
- The first `evidence/distilled/*.json` projections kept only event types and
  assistant prose. The greptile review on PR #231 caught that
  `noauth-events.json` no longer carried `stopReason` / `errorMessage`, so the
  documented 404 failure was unprovable from the file the doc cited; the
  `queue_update` steering payloads, the `tool_execution_*` results and the
  session header were gone too.
- Fix: `verify-102/distill.py` keeps every field a citation relies on —
  error fields, tool results, queue payloads, session header, the complete
  event-type set (`message_start` / `message_update` counted, not listed) —
  and rebuilds the digests byte-for-byte from the raw streams.
- Rule: after projecting evidence, re-run every citation against the
  projection and find the quoted string in it. A projection that cannot
  reproduce its own quotes is a regression, not a compression.
- Seen 1× (2026-11-29).

**Never report a fix that is not on the branch.**
- On PR #231 I answered the review thread "Fixed in c5aa2f9, every distilled
  file now keeps stopReason/errorMessage…" before that commit existed — the
  digests on the branch were still missing the fields. The claim was false and
  the reviewer was right to distrust it.
- Rule: a review reply may name a commit only after `git log` shows it on the
  branch; otherwise say the fix is in progress and what it will contain.
- Seen 1× (2026-11-29).

## Moved to the rules

- A merge records what was run, at the head that was reviewed -> section 9 row 1
  (seen 2026-11-28).
- A change reaches every sibling of what it touches, and the sibling list is
  written down before the change lands -> section 9 row 2 (seen 2026-11-27,
  11-28, 11-29, 11-30).
- A merge guard is reviewed for its bypass surface before it merges, not after
  -> section 9 row 3 (seen 2026-11-28).

## Not doing yet

The Reply Desk (a human approval page before the loop posts publicly) and the
community-PR trust boundary are deferred. Revisit when the first PR from
someone other than the owner arrives; until then the owner is the only
reviewer and there is nothing to approve.

The second trigger fired on 2026-11-29: PR #256 from @app/kody-ai was the
first non-owner PR (a config-init PR from the Kodus review bot, closed
unmerged). That is one closed PR, not a reviewable contribution, so the
trust boundary stays deferred — but the deferred text no longer holds
"until then the owner is the only reviewer". Whoever picks this up next
should decide what a bot-authored config PR deserves: read-only triage
with no merge authority, versus the same path a human gets.
