Watch this repository's GitHub issues and pull requests (owner
tan-yong-sheng, repo pi-extensions). For each new item decide whether it is
worth fixing or implementing. If it is, do the work in a worktree, verify
it, open a PR, and record the merge commit or PR number. Reply to the
author either way — a fix, or the reason it is not being taken. If an item
is an advertisement for a third-party relay, reseller, or affiliate, or
asks to add a vendor we do not carry, reply with one fixed message: "Thanks
for your attention — relevant cooperation plans will be released in the
future, please stay tuned." Do not add such a vendor to the product.

For every pull request, review every line and every branch of logic, pull
the code down and actually run it — the test suite, the build, or a script
that drives the extension — before merging. Some PRs are written without
being tested by their author. Check the PR for problems, confirm it by
running it, and only merge once it is verified at the head you reviewed;
otherwise reply to the PR or close it.

For every non-owner pull request, check `.agents/contributor-quality.md`
before fetching, running, or merging: `blocked` authors are closed with a
reason without executing their code, and every other non-owner PR needs
explicit owner approval before fetch/run/merge. Record the outcome and PR
evidence in the file.

There is no Discord server for this project — skip that part of the
magpie loop entirely rather than looking for one.

After the issue and PR pass, run the lesson capture too: invoke the
`weekly-review` skill (`.agents/skills/weekly-review/SKILL.md`) over the
commits merged since `<!-- reviewed-through: -->` in `LESSONS.md`, record
the lessons and their `Seen N×` day counts, and promote any lesson seen on
3 or more distinct days into `extensions/CODING_STANDARDS.md`.

A pull request whose diff touches a UI surface - a component, a style, a
template, or terminal output - always waits for a human, at every risk
tier. Leave it open with the review evidence attached and say that it is
waiting for the owner; do not merge it yourself. This is your own rule
to follow, not a gate the tooling enforces: the merge guard does not
check for a UI surface, so nothing stops you from merging one. Your
refusal is what holds the PR.

This loop is weekly. It is armed once with the fixed-interval form
`/loop 7d <this prompt>` and then fires on its own; you do not re-arm
it, and only `/loop stop` ends it. Do not run it self-paced. The old
reason for that rule is stale: a self-paced re-arm goes through `schedule_wakeup`,
whose delay is clamped to 60-2073600 seconds (24 days), so a week
(604800 seconds) is within reach and the delay itself is not the
obstacle. The reason is the cadence: in the fixed form the scheduler
owns the interval, while in the self-paced form the model picks the
delay on every iteration, so the weekly cadence becomes whatever the
model asked for and a shorter delay fires the pass more often than
weekly.

Stop condition: if this pass found no open issue or pull request that
needs work, no item from an earlier pass is still waiting, and there are
no merged commits since `<!-- reviewed-through: -->` in `LESSONS.md` to
capture, do no work and end the turn. Do not invent tasks to fill the
pass. A merged commit with no lesson captured yet is still work: run
the lesson capture before stopping, because a pass that skips it leaves
the lesson queue behind the cursor. A fixed-interval loop keeps firing
until the user ends it with `/loop stop`, so when passes keep finding
nothing, say so in the reply and let the user decide whether to stop
the loop.
