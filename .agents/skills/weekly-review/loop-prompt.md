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

There is no Discord server for this project — skip that part of the
magpie loop entirely rather than looking for one.

This loop is weekly. When the pass is done, re-arm with
`/loop 7d <this prompt>` if you are running fixed-interval, or call
schedule_wakeup with prompt "/loop <this prompt>" and a 3600 second delay
if you are running self-paced, so the next pass is a week away.
