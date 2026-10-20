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
and the observed session supplied its own argument — a digested run showed
`{"command":"sleep 4; echo \"exit=$?\"","timeout":30}`. The extension was
correctly inert, so a session journey cannot prove the contract; it can only show
that the model happened to provide a value.

Drive the registered handler instead (proven: 3 `PASS`, exit 0, at both the env
override and the built-in default):

```sh
PI_BASH_DEFAULT_TIMEOUT=7 bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
env -u PI_BASH_DEFAULT_TIMEOUT bun .agents/skills/verify-extensions/scripts/probe-bash-timeout.ts
```

## Gotchas

- A live model usually supplies `timeout` itself, which makes the extension
  invisible in a session run. Absence of a timeout in a digest is not evidence
  that the extension failed to load.
- The injected value is not visible in `tool_execution_start` args either — the
  observed start event showed only `command`, even when the handler had filled
  `timeout`. So the digest is doubly blind here; the in-process probe is the only
  honest tier B for this extension.
- `bash-timeout.ts` has no unit test file under `__tests__/` to pair with; the
  probe is its tier A and B at once. If you add behaviour, add the file first.
