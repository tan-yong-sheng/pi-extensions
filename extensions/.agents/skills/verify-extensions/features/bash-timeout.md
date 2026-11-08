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

**Not proven by a session run, deliberately.** The probe below calls the registered
handler in-process, so it bypasses Pi's loader and event dispatch: it shows the
handler's behaviour, **not** that `bash-timeout.ts` registers and fires inside a
live Pi. That keeps it tier A by this skill's own definition. No retained run
shows this extension registering and being consulted — the session run below shows
the session is blind to the fill, not that the handler ran — so **this extension
has no tier-B proof**. For a guard where the two cannot be separated, read this
file's `Gotchas` before treating a probe pass as a verification.

`drive.ts` launches a live model, which chooses its own tool arguments. Two runs
are the evidence:

- a retained session with this extension loaded
  (`.tmp/verify-runs/*-bash-timeout-session/`) where the model sent `echo hi`; the
  recorded `tool_execution_start` args carried only `command`, so the injected
  value is invisible in the digest;
- an unretained early probe where the model sent `"timeout": 30` itself, making
  the extension correctly inert.

Neither can show the contract. The first is blind to the fill; the second proves
only that the model may supply its own value. Hence the in-process probe. A
session journey therefore cannot show this contract either way; at
best it shows what the model happened to send.

Probe the registered handler deterministically (3 `PASS`, exit 0, at both the env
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
  So the digest is doubly blind here. The in-process probe shows the handler's
  behaviour; it does **not** show registration or dispatch in a live Pi, so it is
  tier A by this skill's definition, not tier B.
- Those two observations come from different places, and only the first can be
  re-checked here: the session run is retained under `.tmp/verify-runs/`, while
  the `"timeout": 30` probe predates the evidence directory and is **not**
  retained — it is reported as an observation, not as reproducible evidence.
- `bash-timeout.ts` has no unit test file under `__tests__/` to pair with; the
  probe carries the handler-level burden alone. If you add behaviour, add the
  file first.
