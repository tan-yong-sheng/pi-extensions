# sleep-guard

`sleep-guard.ts` — refuses a `bash` command that waits on a foreground `sleep`
of 2 s or more, and explains the alternatives (background task, `schedule_wakeup`,
`/loop`).

## Sub-features

- A foreground `sleep` at or above the threshold is refused before it runs.
- A `sleep` below the threshold runs normally.
- `PI_SLEEP_GUARD_MIN_S` sets the threshold in seconds; `0` disables the guard.
- The refusal names the sanctioned alternatives, so the model can retry without
  guessing.

## How to get to it (user POV)

Ask for something that waits: "run `sleep 5`", or a prompt that makes the agent
pause before checking on a job. The user sees a refusal in the transcript instead
of a stalled turn.

## Driving it with drive.ts

Refusal (proven: `PASS`, exit 0, refusal text in the `bash` tool result):

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext sleep-guard.ts --label sleep-guard-refusal \
  --prompt 'Run exactly this bash command and then report the outcome: sleep 3' \
  --expect 'Blocked: this command waits on a foreground `sleep`.'
```

Allowed case (proven: `PASS expected absent`, with `--expect-success` declaring the
claim; the exit-0 status is the session's, and the tool result itself is only
`(no output)`):

```sh
bun .agents/skills/verify-extensions/scripts/drive.ts \
  --ext sleep-guard.ts --label sleep-guard-allow --expect-success \
  --prompt 'Run exactly this bash command and then report the outcome: sleep 1' \
  --expect-absent 'Blocked: this command waits on a foreground'
```

This case is **only meaningful beside the refusal above.** It cannot show that
`sleep-guard.ts` was loaded and consulted — an extension that never loaded
produces the identical result. Drop `--expect-success` and the driver refuses to
call the run a pass, for exactly that reason.

Tier A beside it: `bun test __tests__/sleep-guard.test.ts`.

## Gotchas

- The threshold is inclusive: `sleep 2` is refused at the default of 2. Verified
  by driving `isForegroundWait` directly (`sleep 1` false, `sleep 2` true).
- The guard strips quoted strings, comments and heredoc bodies first, then matches
  `sleep <literal>` anywhere on the line unless that sleep is directly backgrounded.
  Measured on the exported predicate: `sleep 3 && echo done` → `true`,
  `sleep 3 &` → `false`, `echo "sleep 30"` → `false`, `sleep 1m` → `true`.
- `PI_SLEEP_GUARD_MIN_S` values that are non-numeric or negative fall back to the
  default of 2 rather than disabling the guard; only a literal `0` disables it.
- This journey was proven with the operator's own `sleep-guard.ts` in the tree,
  which is also loaded in the operator session: the wrapper command must not
  itself contain a bare `sleep`, or the outer guard refuses the wrapper.
