# bash-timeout

`bash-timeout.ts` — gives a `bash` tool call a default timeout when the caller
left one unset, so a hung command cannot block a session forever.

## Sub-features

- Fills `timeout` only when it is `undefined`/`null`; never overwrites an explicit
  value.
- Leaves non-bash calls alone.
- `PI_BASH_DEFAULT_TIMEOUT` (seconds) sets the default; a non-positive or
  non-numeric value falls back to 120.

## How to get to it (user POV)

Ask for a command that hangs. The user sees it stop at the default instead of the
turn never returning. With `PI_BASH_DEFAULT_TIMEOUT=300` the ceiling moves.

## Driving it with drive.ts

**Not driven by a session run, deliberately.** `drive.ts` launches a live model,
which chooses its own tool arguments. In one observed run the model supplied
`"timeout": 30` itself, so the extension was correctly inert and the session
proved nothing about it. In another, the extension did fill the default — and the
injected value was still invisible in the recorded args, which carried only
`command`. A session journey therefore cannot show this contract either way; at
best it shows what the model happened to send.

Drive the registered handler instead (proven: 3 `PASS`, exit 0, at both the env
override and the built-in default):

```sh
PI_BASH_DEFAULT_TIMEOUT=7 bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
env -u PI_BASH_DEFAULT_TIMEOUT bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
```

## Gotchas

- A live model may supply `timeout` itself, which makes the extension invisible in
  a session run. Absence of an effect in a digest is not evidence that the
  extension failed to load.
- Even when the handler fills the value, it is not visible in
  `tool_execution_start` args — an observed start event carried only `command`.
  So the digest is doubly blind here, and the in-process probe is the only honest
  tier B for this extension.
- Those two observations come from specific runs recorded under
  `.tmp/verify-runs/`. They are observations of those runs, not a claim about how
  often a model supplies its own timeout.
- `bash-timeout.ts` has no unit test file under `__tests__/` to pair with; the
  probe is its tier A and B at once. If you add behaviour, add the file first.
