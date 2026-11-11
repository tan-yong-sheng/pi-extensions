# ADR-0004: Runner joins the SDK seam — the child creates its own session

Status: accepted (2026-11-10)
Scope: `task-orchestrator` extension — `subagents/runner.ts` + the SDK-seam budget

Amends: ADR-0001's file-list consequence (the confinement budget, not the
decision itself — the "no broad abstraction" verdict stands).

## Context

ADR-0001 confined Pi SDK touch to `index.ts` + `subagents/subagent.ts` +
`ui/background-task-inspector.ts` and treated that confinement as a
consequence of its decision. The control-channel spec
(`docs/specs/subagent-control-channel.md`, #80) requires the background
subagent child to become a **runner process** that creates a live Pi
session through the SDK, prompts it once, writes the JSON event stream the
log readers already parse, and watches a file inbox for steer/follow-up
requests.

A child process cannot share the parent's session objects: the session
must be created inside the child, not handed to it. `subagents/runner.ts`
is therefore a fourth file that must import the SDK — the first file
outside `index.ts`/`subagent.ts`/`background-task-inspector.ts` to do so.

The gate that enforces the seam is `extensions/lib/sdk-gate.ts`. Its
Tier 1 fails at zero on: (a) a host package that stops resolving
(`TS2307`), or (b) a NEW type error in a file that imports a host
package, where "imports" means an import/dynamic-import/require
specifier matching `@earendil-works/pi-coding-agent`, `pi-tui`, `pi-ai`,
`pi-agent-core`, or `typebox` — not merely naming the package in a
comment. The gate does not count files; it reports the count of
SDK-touching files as part of its PASS line.

## Decision

The SDK-seam budget moves from three files to four, explicitly:

- `index.ts` — extension entry, host bindings, tool registration.
- `subagents/subagent.ts` — dispatch path, session file handling, agent
  catalog.
- `subagents/runner.ts` — **new**: the background-subagent child process.
  Parses the same argv the old `pi --mode json -p` child got, builds
  services + runtime through `createAgentSessionServices` /
  `createAgentSessionFromServices` inside `createAgentSessionRuntime`,
  prompts once, projects events to the JSON stream, disposes.
- `ui/background-task-inspector.ts` — overlay host (`Component` only).

The gate's file-matching rule counts `ui/overlay-details.ts`,
`ui/overlay-frame.ts`, and `ui/task-row-format.ts` as SDK-touching
because each has `import type { Theme } from "@earendil-works/pi-coding-agent"`.
Those imports are type-only (erased at runtime) but they match the
gate's import-specifier regex, so they count toward the 38. The
CODING_STANDARDS.md §2 list names the four *runtime* SDK seams; the
gate counts all seven because it cannot distinguish type-only from
value imports without a typecheck.

The runner's SDK surface stays mechanical: create a session, prompt it,
subscribe to events, dispose. `RunnerSession` already declares
`steer`/`followUp` so the inbox watcher (#96/#98) attaches without
reshaping the module. No rendering, no delivery, no daemon logic moves
into the runner.

`subagents/control-inbox.ts` is the counter-example: it defines the
control-channel protocol (request shape, validation, atomic write,
consumption) and touches no host package — pure filesystem work under
`bgTasksTmpDir()`. The protocol has exactly one owner; the parent and
child sides cannot drift because there is one definition.

## Rationale

1. **The child must own its session.** A background subagent is a
   separate process; the parent's `AgentSession` objects cannot cross
   the process boundary. The runner is the only place a live session
   can exist for the child.
2. **The seam stays narrow.** The runner uses the same SDK surface
   print-mode uses (`createAgentSessionRuntime`, `session.prompt`,
   `session.subscribe`, `runtime.dispose`) plus the two delivery
   methods (`steer`, `followUp`) the control channel needs. No new
   abstraction is introduced; the runner is a mechanical port of
   `pi --mode json -p`'s session lifecycle.
3. **The ratchet is real.** `sdk-gate.ts` Tier 1 fails on any new
   type error in an SDK-touching file and on any host-package
   resolution failure. The file count is reported in the PASS line
   (`PASS: 0 - 38 SDK-touching files clean, seam intact`), so a
   reviewer can see the number move. The gate does not, however,
   enforce a per-file budget — it enforces zero new errors, not a
   maximum file count. The budget lives in this ADR and
   `CODING_STANDARDS.md` §2; the gate enforces the *quality* of the
   seam, not its *size*.
4. **The denominator moved for unrelated reasons.** ADR-0001's "3/22
   prod, 19 FREE (86%)" was computed when the extension had 22 prod
   files. It now has 43 prod files (before this feature: 37; the
   control-channel spec added `control-inbox.ts`, `control-client.ts`,
   and `runner-invocation.ts`, the runner added `runner.ts`, and the
   control-channel surface work added `inbox-action.ts` and
   `ui/inbox-state.ts`).
   Under the gate's rule, 7 of the 43 prod files import a
   host package, so the FREE count is 36/43 (84%) — the ratio fell
   because the six new prod files include one SDK-touching file
   (`runner.ts`) and five SDK-free files. The
   absolute file list is what matters; the ratio is informational.

## Consequences

- SDK-touching prod files under the gate's rule: `index.ts`,
  `subagents/subagent.ts`, `subagents/runner.ts`,
  `ui/background-task-inspector.ts`, `ui/overlay-details.ts`,
  `ui/overlay-frame.ts`, `ui/task-row-format.ts` — **7 files** (the
  three `Theme`-only imports in `overlay-details.ts`/`overlay-frame.ts`/
  `task-row-format.ts` are type-only and erased at runtime, but they do
  match the gate's import-specifier rule, so they count). The
  CODING_STANDARDS.md §2 list names the four *runtime* SDK seams; the
  gate counts all seven because it cannot distinguish type-only from
  value imports without a typecheck.
- The gate's PASS line reports **38 SDK-touching files** total
  (including tests), up from 36 before #97. The two new files are
  `subagents/runner.ts` (prod) and `subagents/runner.test.ts` (test).
- `CODING_STANDARDS.md` §2 names the same four-file list as this ADR
  (the runtime SDK seams). The gate's 38-file count includes the
  three `Theme`-only type imports in `ui/overlay-details.ts`,
  `ui/overlay-frame.ts`, and `ui/task-row-format.ts`, which the
  standards file does not list because they are type-only.
- The runner must not grow rendering, delivery, or daemon logic. If a
  future change needs those, it belongs in the parent or in a
  SDK-free module, not in `runner.ts`.
- Revisit only when a concrete second host appears (e.g. a headless
  CLI runner needing delivery without `pi.sendMessage`) or when the
  SDK surface the runner uses changes shape. The amendment is a
  budget move, not a new abstraction.

## Evidence

- Gate output: `bun run gate` → `PASS: 0 - 38 SDK-touching files clean, seam intact`
- File count derivation: `find . -name '*.ts' ! -name '*.test.ts' ! -path './node_modules/*' | wc -l` → 43 prod files; SDK-touching prod files → 7 (see Consequences).
- Before/after: `git ls-tree -r --name-only f0abe72^ -- extensions/task-orchestrator | grep '\.ts$' | grep -v '\.test\.ts' | wc -l` → 37; `git ls-tree -r --name-only 7c20608 -- extensions/task-orchestrator | grep '\.ts$' | grep -v '\.test\.ts' | wc -l` → 39; the full control channel (adding `control-client.ts`, `runner-invocation.ts`) → 41.
- SDK-touching files before #97: `index.ts`, `subagents/subagent.ts`, `ui/background-task-inspector.ts`, `ui/overlay-details.ts`, `ui/overlay-frame.ts`, `ui/task-row-format.ts` — 6 prod files (the three `Theme`-only imports were already present).
- SDK-touching files after #97: same 6 + `subagents/runner.ts` = 7 prod files.
- Test files: `subagents/runner.test.ts` imports `AgentSessionEvent` type and `AgentSessionRuntime` type — matches the gate's rule.
- `control-inbox.ts` imports only `node:fs`, `node:path`, `../model/task-state.ts`, `../ui/terminal-escapes.ts` — zero host packages.

## Related

- Amends ADR-0001's Consequences section (the file-list budget). The
  Decision and Rationale of ADR-0001 are unchanged: no broad pi-SDK
  abstraction, narrow seams, locality preserved.
- Spec: `docs/specs/subagent-control-channel.md` §"SDK seam and the
  ADR-0001 budget" — this ADR is the amendment that spec requires.
- `extensions/lib/sdk-gate.ts` — the gate that enforces the seam.
- `extensions/task-orchestrator/CODING_STANDARDS.md` §2 — the same
  file list, kept in sync.
- ADR-0002 (`/subtask` forks the live session) and ADR-0003
  (`/subtask` blank fallback) are unaffected: they operate inside
  `subagent.ts`, which was already on the seam.
- The runner's SDK surface is deliberately narrow: create a session,
  prompt it, subscribe to events, dispose, and the two delivery
  methods (`steer`, `followUp`) the control channel needs. No
  rendering, no delivery, no daemon logic moves into `runner.ts`.
