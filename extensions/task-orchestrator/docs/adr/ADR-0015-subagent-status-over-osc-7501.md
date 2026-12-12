# ADR-0015: Subagent status travels over OSC 7501, not a client API

Status: accepted (2026-12-05)
Scope: `task-orchestrator` extension — the subagent status channel
(`subagents/program-status.ts`, `subagents/program-status-reporter.ts`,
`subagents/program-status-host.ts`)

## Context

The parent Pi session can dispatch background subagents that outlive the
turn that started them. The user then needs a way to see, from the
terminal, that a subagent is still running — and that it is not the
parent session that is busy.

Two ways were available:

1. **A client-specific socket API.** Herdr (the terminal multiplexer the
   user runs) exposes a socket protocol that a program can push state
   into, and Herdr Core / Herdr App consume it. It is rich: per-task
   state, titles, progress.
2. **OSC 7501, the Program Status Protocol.** The program writes a
   zero-width escape sequence to the terminal. The terminal decides what
   to do with it. Pi itself already reports its own state this way.

The choice is not "which is more capable" — it is "which works on the
machine the user is actually on". The socket API needs Herdr installed and
running on every machine, and ties the extension to one client. OSC 7501
needs nothing: a terminal that does not know the protocol ignores the
sequence, and a terminal (or dashboard) that does know it shows the
records for free. Herdr itself parses OSC 7501, so the same bytes reach
Herdr Core and Herdr App without a Herdr-specific code path.

## Decision

**Subagent runs are reported as OSC 7501 child records. No client-specific
integration is added.**

1. The parent session owns the root record — that is Pi's own reporter,
   unchanged. The children live under their own segment, `subagents/<run>`.
   A `clear` of a CHILD record is scoped to that record and its descendants,
   so the children do not disturb each other. A `clear` of the PARENT's
   record carries no id, and the protocol reads that as "remove every record
   on this terminal": the children go with it. The `subagents/` prefix is
   grouping, not isolation. The host therefore watches stdout for that
   sequence and rewrites the child records afterwards (decision 7).
2. One record per background subagent run, recomputed from the daemon
   snapshot on every poll. Only the difference is written: a poll every
   few seconds must not rewrite the same bytes.
3. The record never carries prompt text, model output, or any other
   content the terminal grid is not for. It carries the agent name and a
   fixed one-line state message.
4. A finished run is reported once and then cleared: the daemon keeps a
   finished task in the snapshot for a long time, and one record per run
   would fill the terminal's status list with history. A run that was
   already finished in the FIRST snapshot this process saw is history and
   is not reported, so a session start does not flash the whole history; a
   run that finishes while this process is watching is reported even when
   it finished between two polls. A record whose task left the snapshot
   is cleared the same way.
5. Reporting is off outside the interactive TUI, off on a non-terminal,
   and off with `PI_PROGRAM_STATUS=0` — the same switch that turns Pi's
   own root report off.
6. On resume after a suspend the records are sent again: the terminal
   drops the whole record set while suspended and the runtime that
   replaces this one cannot restore it.
7. The same wipe happens when the TUI stops for an external editor or
   dialog: Pi's `ProcessTerminal.stop()` writes one no-id
   `state=clear`, which the protocol reads as "remove every record".
   No extension API reports that stop, so the host observes the exact
   sequence on stdout and, once it has been forwarded, invalidates the
   difference cache and re-writes every record from the last snapshot —
   the footer poll may be idle, so nothing else would restore them. Pi
   restores only its own root record on start; the children are this
   extension's to restore.

## Consequences

- The work is client agnostic by construction. Herdr 0.9.5 ignores the
  sequences entirely (it does not parse OSC 7501 at all); Herdr Core and
  Herdr App show them. Every other OSC 7501 terminal shows them too.
- A Herdr-native enhancement remains possible as a follow-up and is
  explicitly not required by this decision. It would be a second channel
  for the same facts, not a replacement.
- Because the terminal owns the record set, this process must clear its
  records when it ends. A hard kill cannot clear them, but the protocol
  drops `working` records at process exit; `done`/`error` records linger
  until the next session clears them or the user interacts with the
  status list.
