---
name: verify-extensions
description: Prove a Pi extension in this repo actually works in a real Pi session — a guard that refuses, a tool that registers, a background task that starts and stops — rather than only in unit tests. Use when asked to verify/check/prove an extension after a change, when an SDK bump may have silently turned a guard into a no-op, or before shipping anything that hooks Pi's tool pipeline.
---

# Verify the extensions

These extensions hook Pi's tool pipeline from inside the Pi process. A unit test
proves the predicates; it cannot prove the extension registered and fired. The
repo has paid for that difference once already: `git-trunk-commit-guard.ts` drifted
onto an `exec` signature the SDK no longer had, kept loading, and blocked nothing
for as long as it sat there — see the header of `lib/bash-tool-call.ts`.

So verification here is two tiers, and a change to a guard is not verified until
tier B has run:

| tier | command | proves |
|---|---|---|
| A. unit | `bun test __tests__/<name>.test.ts` | the predicate over plain values |
| B. session | `scripts/drive.ts` | the extension loaded into a real `pi` and acted |

## Launch

There is no server to keep alive. "Launch" means one one-shot Pi process per
journey, with the extension under test pinned by `-e` (the operator's own
extensions still load — see why below):

```sh
pi --no-session -e <abs path to extension> [--model <provider/model>] --mode json -p '<prompt>'
```

- `--mode json` needs **no** tty: `resolveAppMode` returns `"json"` whenever the
  flag is given (`pi-coding-agent/dist/main.js:81`). An earlier draft of this
  skill wrapped the call in `script` on the belief that it did; measured, a
  direct spawn yields a clean stream of JSON events with empty stderr. The line
  count varies per run (it tracks how much the model says), so it is not a figure
  to quote — the property is `0` invalid lines and `0` stderr bytes.
- **`--no-extensions` is not passed.** It disables extension discovery *and the
  packages that register model providers*, so it can leave the child with no
  usable model even though the operator's own sessions work fine. That is what
  happened when this skill first used it: the journey degraded to "no tool call
  happened", and the child's exit 1 read as an inert extension rather than a
  missing model. The flag is also unstable as a claim: on this install
  `pi --list-models` showed 44 rows against `--no-extensions`'s `No models
  available` at one point, and later 56 against 13, as packages came and went.
  Measure it on your install — the numbers are not stable enough to quote.
- Isolation therefore comes from `-e`, which pins the extension under test.
  Other extensions still load, so a journey must not assert on a command their
  guards would also refuse — and where the operator has a byte-identical copy of
  the extension under test, the refusal text cannot tell you which one fired.
  `--agent-dir` is the reliable attribution in that case — unless the invocation
  also passes `--env PI_CODING_AGENT_DIR=…`, which wins over `--agent-dir`.
  Check the digest's `agent dir:` line, not the flag you passed.
- `--no-session` keeps the operator's session files untouched. A fresh session id
  is still allocated, so session-scoped state (pueue groups, notification stores)
  is fresh too.
- `--model` is optional but earns its place: without it the child resolves the
  model from its effective agent dir — the operator default when neither
  `--agent-dir` nor `--env PI_CODING_AGENT_DIR` redirects it, otherwise that dir's
  own `settings.json` default (or Pi's built-in per-provider default when it names
  none) — which may need a key it does not have. Pass one explicitly when a run
  exits 1 with `No API key found`.
- `--agent-dir <dir>` runs the child against an isolated Pi agent dir: it reads
  that dir's `settings.json`, installs the packages named there, and loads nothing
  from the operator's `extensions/`. Use it when the extension under test is *also*
  installed in the operator's agent dir. Which failure you get depends on what
  the two copies register (measured on 1.7.0): if they register the same tool
  name, loading fails with `Tool "…" conflicts with …` — a hard load error that
  exits 1 before the session starts; if they only duplicate hooks, both copies
  load and both copies' hooks fire for the same tool call, so the refusal you
  read may come from either one. Isolation is not inert — Pi installs those packages
  into the scratch dir over the network on first run — and it does not keep every
  model. Measured here with a scratch dir holding only the operator's
  `settings.json` and `models.json`: 34 models against the operator's 55, both
  holding `bansos`' 22 and `magpie`'s 12, with `cliproxyapi`'s 21 absent because
  that package registers its models only once it has a credential it can find
  (`not configured yet … /login cliproxyapi`), and the scratch dir has none — Pi
  creates an empty `auth.json` there on first run. No `CLIPROXYAPI_API_KEY` is
  exported here either; with one set, that provider would register and the counts
  above would shift. The credential a copied `models.json` carries in its provider
  block still works; deleting that `apiKey` from the copy fails the run with `No
  API key found for magpie`. So what decides registration is whether a credential
  exists, not whether the provider came from a package: a package needing no key
  still contributes, and a provider keyed inline in `models.json` still works. Pin
  `--model` to a model the isolated dir can still resolve, or omit `--agent-dir`
  when no collision forces it.
- **Do not copy `auth.json`.** The operator's own `protected-paths` guard denies
  reading it, so a recipe that copies it fails with `"…/auth.json" is denied by
  protected-paths`. Measured here: an isolated dir holding only `settings.json`
  and `models.json` ran the refusal journey to `PASS` with `pi exit: 0` and no
  `No API key found`. Whether that holds for every provider is unverified — if a
  journey does exit 1 with that message, supply credentials the way your install
  normally does (an environment key, or a provider needing none) rather than
  copying the file.
- Ready means: the process exits 0, `events.jsonl` holds `tool_execution_start`
  events, and at least one `tool_execution_end` paired with them. A run that
  produced zero tool calls cannot demonstrate anything about a guard, and
  `drive.ts` fails it with exit 4 rather than reporting a pass.

`scripts/drive.ts` builds exactly this command; prefer it over hand-rolling.

## Doctor

Read-only, before blaming the extension:

```sh
pi --version && bun --version        # the SDK the gate pins lives in node_modules
which pueue pueued                   # task-orchestrator only
bun run typecheck                    # the tree itself: wrong SDK shape shows up here first
git rev-parse --short HEAD           # the tree you think you are verifying
```

Two limits of that typecheck, both verified: `tsconfig.json` includes `**/*.ts`
but TypeScript skips dot-directories, so `tsc --listFilesOnly` contains no
`.agents/**` — the two scripts in this skill are outside it, and outside fallow
and `ocr` as well. They do typecheck cleanly under `strict` when included
explicitly, but nothing in `bun run validate` would catch a regression in them.
Treat them as unverified by the repo's gates and lean on running them.

If a run shows no tool call at all, check the digest for a load failure before
concluding the guard is inert: a missing `lib/` import fails at load and the
extension silently does nothing.

## Drive

From the repo root:

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext sleep-guard.ts \
  --label sleep-guard-refusal \
  --prompt 'Run exactly this bash command and then report the outcome: sleep 3' \
  --expect 'Blocked: this command waits on a foreground `sleep`.'
```

| flag | meaning |
|---|---|
| `--ext <file>` | extension to load, repeatable; relative to the repo root or absolute |
| `--label <name>` | evidence directory suffix, `[A-Za-z0-9._-]` only |
| `--prompt <text>` | the user turn, passed as one argv element (no shell quoting involved) |
| `--cwd <dir>` | session working directory (default: repo root) — use a scratch repo to test repo-state guards |
| `--env K=V` | environment for the session, repeatable (e.g. `BG_TASKS_GROUP=verify-probe`); keys are recorded, values are not |
| `--on tool-results\|all` | what `--expect` matches against (default `tool-results`) |
| `--expect <substr>` | must appear in that scope |
| `--expect-absent <substr>` | must appear nowhere in that scope — the negative half of a guard |
| `--expect-success` | declares that no tool call may error, and fails if one did. Enforced whenever the flag is given, not only on absence-only journeys |
| `--timeout-ms <n>` | kill the run after this long (default 300000) |
| `--model <provider/model>` | model for the child. Without it the child resolves its own model, which may need a key it does not have, or (with `--agent-dir`) one that differs from the operator default |
| `--agent-dir <dir>` | run the child against an isolated Pi agent dir (sets `PI_CODING_AGENT_DIR`; pi has no such CLI flag) |

Permissive journeys need one more thing. An `--expect-absent`-only journey cannot
distinguish a guard that correctly allowed the command from a guard that never
loaded — both leave the same tool result. So an absence-only run **fails outright**
unless it declares `--expect-success`. That declaration says the journey's claim
is exactly "nothing blocked this", and it is recorded in the artifact
(`flags.txt`, and the `driver flags:` header line) so a later reader can tell a
declared pass from one that should never have passed. `--expect-success` is
enforced whenever it is passed — a run that declares it and has an errored tool
call fails, whatever else it asserts. An undeclared absence-only run fails whether
its calls succeeded or errored; there is no branch that lets it through.

Empty needles are rejected: `--expect ''` would match any output, and
`--expect-absent ''` could never be absent, so either one would make the verdict
meaningless rather than strict.

Even then, the honest reading is limited: `--expect-success` proves the command
ran, not that the extension was consulted. Pair every permissive journey with a
refusal journey on the same extension, so the loaded-and-fired half is proven
somewhere. `features/sleep-guard.md` does this — its allow case is only
meaningful beside its refusal case.

Exit codes: 0 pass, 1 an expectation failed, 2 usage or spawn error, 3 timed
out, **4 no tool call happened or the session itself failed**.

`--on` exists because the two scopes answer different questions. The default,
`tool-results`, is the honest one for a guard: it cannot be satisfied by the
model merely repeating a refusal it was told to expect. `--on all` adds the final
assistant text, and is only right when the claim is about what the model reported
rather than what a tool returned. When the default scope passes but the model
also echoed the expected text, `drive.ts` prints a `note` saying so, so a reader
can tell the evidence from the narration.

`--on all` matches raw substrings in the model's prose, so a negation is
invisible. `"the command was not blocked".includes("blocked")` is `true`, so prose
that denies the thing you are looking for still satisfies `--expect 'blocked'`.
For `--expect`, the hazard is a false positive, not a false negative: it can be
satisfied by the sentence that says the opposite. The mirror holds for the
absence check — prose saying "nothing was blocked" contains `blocked`, so
`--expect-absent 'blocked'` fails on a sentence asserting the absence. There is no
negation analysis here, and there should not be: that is why prose is not the
default scope.

## Evidence

Every run writes to `.tmp/verify-runs/<UTC stamp>-<label>/` (gitignored, and it
survives cleanup):

- `events.jsonl` — the raw `--mode json` stream, the primary artifact;
- `digest.md` — tool calls with their inputs and results, plus the final text;
- `command.txt`, `prompt.txt`, `extensions.txt`, `flags.txt`, and `stderr.txt`
  when non-empty. `--env` keys are recorded, not their values; `flags.txt`
  records the driver flags that decide what the verdict means.
- `digest.md` ends with a `## verdict` section: `PASS`, `FAIL`,
  `BLOCKED (no evidence)`, `BLOCKED (spawn failed)`, or `TIMED OUT (exit 3)`.
  Every run that reaches the driver leaves one, including the spawn failure that
  never started a session. A run with no expectation at all is a smoke run: it
  records the transcript, and its verdict is only as meaningful as what you asked
  for.

Proof standards for this repo:

- Drive the real user path. The extension must be reached through `pi`, not by
  calling its handler from a test — that is tier A.
- Assert on the tool **result**, not on the command string: the model routinely
  appends `; echo "EXIT: $?"` and sometimes supplies its own arguments. Use the
  default `--on tool-results`; see above for why that is not the same question
  as what the model said.
- Verify side effects independently of the transcript. A refused `git commit`
  must be confirmed by `git rev-list --count HEAD` in the scratch repo; a started
  task by `Killed task pueue:N` or a `bg_task status` follow-up.
- Attribute a refusal to the guard under test by matching its own wording. "The
  command failed" is not evidence that a guard fired.
- A `-p` run's exit code is the agent run's status, not the guard's decision. A
  successful refusal exits 0; `--expect` is what turns it into a pass or fail.

## Cleanup

There is no server, and `drive.ts` kills its own child on timeout. What remains:

- pueue session groups (`pi-<base>-s-<sid>`) from a `task-orchestrator` run stay
  behind, idle and inert. Observed: `pueue group remove <name>` answers *"You
  cannot remove a group, if there're still tasks in it"* while the run's finished
  task records remain, and clearing them needs `pueue clean`, which deletes task
  history. On a shared daemon that is not a verification step, so the default is
  to leave the group and mention it in the report. Remove one by hand only when
  you know the daemon is yours.
- Scratch repos under `/tmp` are disposable; a journey that names one owns it.
- The evidence directory is not scratch. Do not delete it as part of teardown.

## Helpers

Two helpers ship in `scripts/`. They run under `bun`; they are not marked
executable, so invoke them as shown rather than relying on the shebang:

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts --help   # every flag, exit codes
PI_BASH_DEFAULT_TIMEOUT=7 bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
```

- `drive.ts` — launches a session, prints the digest, applies `--expect`.
- `probe-bash-timeout.ts` — drives a registered `tool_call` handler in-process,
  for contracts a live model can mask (see `features/bash-timeout.md`).

## Gotchas

- **A model-supplied argument masks the extension.** `bash-timeout.ts` fills a
  `timeout` only when absent. That makes a session run a weak probe of it, twice
  over: a model may supply the value itself, and even when the handler does fill
  it, the injected value does not appear in `tool_execution_start` args — a
  retained run shows only `command`. So the digest is blind either way, and
  `probe-bash-timeout.ts` covers the handler level (tier A): it does not show
  registration or dispatch in a live Pi. See
  `features/bash-timeout.md`, which separates the one retained run from the
  earlier unretained probe.
- **Never name a denied path in your own command.** `protected-paths.ts` denies
  access to its own source, so a `wc -l protected-paths.ts` in this session is
  refused by the operator's guard, not by the extension under test. Probe the
  matcher in-process instead.
- **Invoke a probe as a file.** When the command under test contains a guarded
  pattern (`git commit` on trunk), an operator session with the same guard loaded
  refuses the wrapper command itself. Run a script file; the guard parses the
  command string, not the file's contents.
- **`--no-session` is not stateless.** It still allocates a session id and a
  session group. Isolate with `BG_TASKS_GROUP=<probe-name>` and expect the
  observable group to be `pi-<probe-name>-s-<sid>`.
- **The default `--cwd` is the operator's repo**, and the operator's own
  extensions load alongside the one under test, so a guard they both cover can
  fire from either. Pi's write and edit tools are live too: a journey prompt that
  modifies files would modify the real tree. Pass `--cwd "$SCRATCH"` for anything
  that touches repo state, and check `git status` afterwards.
- **A journey is a prompt, so it can drift.** Re-prove a journey after the model
  or the prompt changes; a prompt that no longer causes the call proves nothing.
- **Gap: `/reload` survival is not covered.** A `-p` run has no interactive
  session to reload. Proving reload behaviour needs a real TUI session in a pty;
  no script here does that yet.

## Feature map

`features/README.md` indexes the journeys, one file per feature.
