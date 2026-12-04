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

This loop is weekly. Re-arm it with the fixed-interval form
`/loop 7d <this prompt>`. Do not run it self-paced: a self-paced wake-up
can only wait up to 3600 seconds, so it would fire hourly instead of
weekly.
