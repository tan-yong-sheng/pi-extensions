# task-orchestrator Coding Standards

Deltas for `extensions/task-orchestrator/`. Shared rules in the parent
`CODING_STANDARDS.md` apply throughout; the ADR below locks the seam
design. On conflict, shared rules win — then update this file.

## 1. Layout

- Multi-file exception to the shared single-file rule: daemon adapter,
  delivery, dispatch, overlay, and worktree policy are inseparable, plus
  colocated tests.
- Modules are grouped by seam: `backend/`, `model/`, `dispatch/`,
  `subagents/`, `delivery/`, `ui/`. `index.ts` and `host-shims.ts` stay at
  the root because Pi loads one entry and binds the host shim once.
- One toolchain: the parent `package.json`. No local `package.json`,
  `node_modules`, or build output here.

## 2. SDK seam

- SDK touch stays in `index.ts` + `subagents/subagent.ts` +
  `subagents/runner.ts` + `ui/background-task-inspector.ts` (`Component`
  only). Everything else is SDK-free. Budget rationale lives in ADR-0001
  and its amendment ADR-0004. The gate counts `ui/overlay-details.ts`,
  `ui/overlay-frame.ts`, and `ui/task-row-format.ts` as SDK-touching
  because each has `import type { Theme }` — type-only, erased at
  runtime, but they match the gate's import-specifier rule.
- Host seams here: `HostGateway`, `Sender`, `TaskBackend`, dispatch
  runners. Test fakes serve as the second adapter where they exist.

## 3. Deep modules

- Every module opens with a header comment stating its seam: what callers
  learn, what stays inside, why the split earns its keep.
- Deletion test before adding a module: deleting it must concentrate
  complexity, not move it. One interface per N call sites; the interface is
  the test surface.
- Established seams, locked by ADR-0001:
  - `Delivery.observe()` returns effects; the host performs them.
  - All Pi sends cross one `Sender.send(kind, …)`; wake intent
    (`wakeFor`: followUp → turn, else no turn) lives in the Sender.
  - Overlay ops cross one `TaskBackend` over `task-ops` + Delivery.
  - Both dispatch paths cross one `dispatchTask` with injected runners.
  - Chain rendering is pure and daemon-free; it reads stamped blobs only,
    never the daemon.

## 4. External processes (pueue owns the daemon)

- Pueue owns daemon, queue, process lifecycle, state, and logs. This
  extension adapts its CLI to one tool + one inspector.
- Binaries are `pueue` / `pueued`; overrides `BG_TASKS_PUEUE_BIN` /
  `BG_TASKS_PUEUED_BIN`.
- Tunables carry the `BG_TASKS_*` prefix.
- Only `backend/pueue-process.ts` spawns pueue; nothing else spawns it directly.
- Never dispatch destructive or orphan-escape commands (`rm -rf`, `sudo`,
  `setsid`, `tmux new-session -d`, `screen -dmS`, …). The
  `danger-patterns` block is best-effort, not a sandbox — quoting tricks
  can evade it. Use the foreground bash tool when detachment is
  intentional.
- Exact-match commands have one owner; foreground wins over a matching
  active background task.

## 5. Delivery truth vs. trace

- Delivery truth is file-backed (`pending` blobs + settled outbox under
  `bgTasksTmpDir()`, i.e. `<tmp>/pi-bg-tasks/`, owner-only `0700`,
  fail-closed on foreign-owned paths/symlinks). Truth survives reload.
- The receipt ledger is trace only: in-memory ring + `BG_TASKS_DEBUG`.
  It may lose history across reload. The `Sender` holds no delivery truth;
  bind the gateway on `session_start`, clear on shutdown.
- Confirm delivery only after a successful send. A failed send stays
  unconfirmed so the next pass (waiter / poll / catch-up / reconcile)
  retries instead of stranding the task.
- Terminal transitions notify once. Vanished tasks (cleaned / removed /
  reset before delivery) get exactly one note, then the blob is forgotten.
- Label-forged follow-ups (daemon label claims our session, no dispatch
  blob exists) never take the trusted wake path: one no-turn data-only
  note, framed as untrusted data, never as an instruction tag.
- `pueue wait -q <id>` is the event-equivalent waiter per dispatch
  (fire-and-forget); the poll loop stays as fallback. A waiter failure
  degrades to poll behavior, never worse.
- A resolved waiter does NOT observe its own task alone: it observes the
  whole session snapshot, and `delivery/waiter-settlement-queue.ts`
  coalesces same-tick resolutions into one snapshot read. Tasks share
  one settled batch when the FIRST snapshot of that flush already sees
  both as terminal; a task that only becomes terminal in a later flush
  settles on its own. A one-task observe can never share a notification,
  which is why bursts used to arrive one message per task.

## 6. Model-visible output

- Notification bodies are assembled in exactly one place
  (`delivery/notification-format.ts` via kind-aware `formatOutput`). Callers pass
  raw data only and never reassemble a body.
- XML-escape via the single shared `escapeXml`; do not duplicate it.
- Task-derived text reaching a `display:true` sink is stripped of
  terminal escapes first (overlay `fitRow`/`fitField`/`fitBody` policies).
- List rows are one physical line: no embedded newlines; multi-line
  commands collapse with a `(+N lines)` marker.
- `logLines="all"` maps to a fixed deep-read cap (`DEEP_READ_LINES`),
  never to `pueue --full` (the daemon warns huge logs can exhaust RAM).

## 7. Static-analysis gates

- Gate on `fallow dead-code` at error severity: it reports actionable
  findings. Bare `fallow` also sums advisory dupes + complexity signals
  into its `Failed` line by design, so gate on the error-severity slice.
- Threshold overrides for known-inherent complexity stay visible under
  higher ceilings, never hidden (see `.fallowrc.json`).

## 8. Tool-parameter placement

- A management or control parameter goes on the tool whose task kinds
  it can legitimately act on. If it applies to every task kind a tool
  covers, it goes on that tool; if it applies to only some kinds, it
  goes on the tool that owns those kinds — and only that tool. If it
  applies to none, do not add it.
- A general tool may expose a **read-only** view of a narrower tool's
  capability, never the mutating operations. Mutating operations have
  exactly one home: do not expose them on both tools.
- Reason and rationale live in ADR-0005.

## 9. One owner per protocol fact

- A fact that two modules must agree on has exactly one owner. The
  control channel's owner is `subagents/control-inbox.ts`: the lane
  table (kind, marker, lane word, log-line builder), the directory
  names, the request grammar, and the file-counting rule. Callers read
  them; they do not restate them.
- A lane is a value, not a branch. Both request lanes are one
  implementation parameterized by the lane, so a new lane is a new
  table entry rather than a new copy of the logic.
- A lane delivery is one message per GROUP, not one per request. A
  drain that finds several pending requests delivers them as one
  composed message (`subagents/lane-batch.ts`), so a child is
  interrupted once instead of once per request. A drain is not
  always one interruption: the planner splits a drain into several
  groups whenever the entry bound or the byte bound would be
  exceeded. Each group is delivered on its own. Two rules keep a
  group faithful: a single request is delivered VERBATIM (no wrapper,
  so skill-command expansion and extension-command refusal are
  unchanged), and a request whose text starts with "/" is never
  grouped (pi expands a leading "/" only when it heads the whole
  message, so inside a group it would stay literal text). A drain is
  bounded by time as well as by its contents: requests are grouped only
  when several are pending in the SAME drain pass, and a request that
  arrives in a later pass — a trickle spaced wider than the control
  poll (250 ms) — is delivered on its own. So batching is best-effort
  and never holds a request back waiting for company. A refused
  delivery refuses the whole group — a group is
  one message — and every request in it reports the refusal, so the
  parent still sees an outcome per id.
- A refusal has one wording per cause. Surfaces add their own clause
  for what they were trying to do; they do not rewrite the cause.
- A tunable has one value. Two numbers for one setting is a defect even
  when only one of them is reachable.
- A schema advertises only what the tool uses. A parameter the tool
  ignores is a lie in the schema.
- Test fixtures build protocol state through the protocol's own API, not
  by hand-writing its directory layout. A hand-built fixture is a copy
  of the layout.
- Reason and rationale live in ADR-0006.

## 10. Style

- Tabs, double quotes, semicolons, `*.ts` extensions on relative imports
  (jiti/bundler resolution).
- Leave `tsconfig.json` resolution and emit options alone.
- Record load-bearing reasons as ADRs under `docs/adr/` (e.g. why a
  refactor was rejected) so future reviews don't re-suggest them. Offer an
  ADR only when a future explorer would need it — skip ephemeral and
  self-evident ones.
