# background-tasks

`task-orchestrator/` — the `bg_task` tool: durable background shell tasks and
subagents through `pueue`, with completion notifications that survive `/reload`.

## Sub-features

- `action=start` submits a command or a subagent and returns its `pueue:<id>`,
  its queue state, and its session group.
- `action=list` scopes to the session, the directory, or everything.
- `action=status` returns state plus a log tail; `action=kill` stops a task.
- `action=wait` blocks on a set of tasks; `action=restart` re-runs in place;
  `action=cleanup` drops inactive session groups.
- A completion wakes the session (`onCompletion=follow-up`) or stays silent.

## How to get to it (user POV)

Ask for something long: a test suite, a build, a slow command. The work leaves
the turn, the footer shows it running, and a follow-up message reports the result
when it finishes. It is still there after `/reload`.

## Driving it with drive.ts

Proven: 3 `PASS`, exit 0 — `list` → `start` → `kill`, with the group observed as
`pi-verify-probe-s-<sid>`.

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext task-orchestrator/index.ts --label background-tasks \
  --env BG_TASKS_GROUP=verify-probe \
  --prompt 'Call the bg_task tool exactly three times, in this order, and nothing else: (1) action=list with scope=session; (2) action=start with command="sleep 20"; (3) action=kill with the id returned by step 2. Then report all three tool results verbatim.' \
  --expect 'Started background task pueue:' \
  --expect 'group: pi-verify-probe-s-' \
  --expect 'Killed task pueue:'
```

`sleep 20` is deliberate: a task that finishes instantly answers `is already
terminal (success)` to the kill, which passes `expect` while proving nothing about
`kill`. Keep the command slower than the round trip.

## Gotchas

- **`BG_TASKS_GROUP` is a base name.** Set it to `verify-probe` and the observable
  group is `pi-verify-probe-s-<session id>`. An assertion on `group: verify-probe`
  fails — this happened, and the corrected assertion is the one above.
- **The session id is fresh even under `--no-session`.** That is why the group is
  isolated per run, and why it is left behind afterwards. Do not try to remove it
  on a shared daemon: `pueue group remove` refuses while the run's finished task
  records exist, and clearing them needs `pueue clean`, which deletes history.
- `pueue status <id>` is not valid CLI syntax for a bare id in this pueue build
  (`Failed to parse query`). Use `pueue --color never status` and read the table,
  or `bg_task action=status id=pueue:<n>`.
- pueue task ids are global across groups on a shared daemon, so a `<n>` you saw
  in one run is not reusable; always take the id from the `start` result.
- Not covered here: survival across `/reload`, `action=wait` with stashed or
  paused siblings, and the sticky notification. Reload needs a real TUI session in
  a pty, which no script in this skill does yet.
