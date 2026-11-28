# ADR-0010: Peer presence is injected into the session, not pulled on demand

Status: accepted (2026-11-28)
Scope: `task-orchestrator` extension — the peer presence module
(`peer/presence.ts`) and the session lifecycle wiring in `index.ts`

## Context

The peer subsystem (ADR-0007, ADR-0008, ADR-0009) makes other Pi
sessions *reachable*: a session registers itself on `session_start`,
peers can list each other with `peer action="peers"`, and messages
arrive as peer messages. Nothing, however, tells a session that other
sessions exist. The registry on disk knows; the model's context does
not. An agent that needs to know a peer is working on the same repo has
to remember to spend a tool call asking.

That pull model has a specific failure mode. A long task is exactly
when knowing about a peer matters most, and exactly when an agent is
least likely to call `peer action="peers"` — it is mid-task, and the
tool is one more thing to remember. The state also goes stale the
moment it is written: a list read at the start of a task says nothing
about a peer that joins twenty minutes later.

The alternatives were considered and rejected:

- A static line in the system prompt telling the agent to refresh
  peers before deciding. Under-used by construction (the agent is
  already deep in the task), it costs a tool call per decision, and the
  prompt-written state is stale immediately.
- Volatile peer state inside the system prompt. The system prompt is
  rebuilt per run; injecting a live peer list there invalidates the
  cached prefix on every change and burns tokens on every turn.
- A separate extension for presence. The registry instance and the
  peer service that owns "who is live" already live in this extension;
  a second extension would need its own reader of the same files and a
  second owner of the same fact.

## Decision

**A live Pi session is told about the other live sessions, once per
session and once per change, through a hidden custom message. The
listing stays pull-based and authoritative; presence is a push
notification that points at it.**

1. `peer/presence.ts` owns the wording and the timing, and nothing
   else. It is SDK-free like the rest of `peer/`: callers hand it a
   `list()` and an `inject(text)`, and it decides what is said.
2. On `session_start`, the extension injects one line naming every
   other live peer with its cwd, truncated past five names with a
   `+N more` count and a pointer to `peer action="peers"`. The line is
   a `customType: "peer-presence"` message with `display: false` and
   `triggerTurn: false`, so it reaches the model as context without
   interrupting a running turn. Every start announces, whatever its
   reason. Gating on `startup`/`new` looked cheaper, but it fails both
   ways: a session that started with no peers writes no line, so after
   a reload it would sit silent while its watcher baselines the peers
   that arrived in between; and a resumed session re-reads a line that
   may name peers which have since left. Restating the current set is
   the one action that makes both cases true. The line is stated even
   when nobody else is live ("No other Pi sessions are live here"), so
   a session whose peers have all left is corrected rather than left
   holding a line that names them. A listing that *fails* is not an
   empty list and says nothing: the previous line stays the last thing
   the model was told, which beats a confident wrong claim.
3. A peer is identified by its session id, not its instance id. The
   instance id is minted per incarnation, so keying on it would report
   every `/reload` of any session as a leave followed by a join.
4. The presence module polls the peer list every 5 s and reports joins
   and leaves, coalesced into one line per poll and throttled to one
   event per peer per 60 s. A change that falls inside the window is
   held, not dropped: it is reported when the window passes, and a
   peer whose join and leave cancel out is never mentioned. Status
   flips (`idle`/`busy`) are not presence events — ADR-0009 already
   pushes those to peers that asked for them.
5. A departure is held for a 15 s grace window before it is reported.
   A `/reload` removes the old registration before the new one is
   written, so a poll landing in that gap sees a peer that is about to
   return. Without the hold, every reload of any session looked like a
   departure followed, 60 s later, by a join — and the join's delay
   came from the throttle, so the pair could not cancel out. A peer
   that comes back inside the window cancels its own departure.
6. On `session_compact`, the presence line is said again, because the
   compaction dropped it with the rest of the old context.
7. The presence watcher stops on `session_shutdown`, reload included,
   so no timer outlives the incarnation that started it.
8. No guard is added to `peer action="send"`. A dead target already
   fails loudly at the socket write, and the registry prunes dead pids
   when it is read.

## Consequences

- A session knows about its peers without spending a tool call, and
  learns about a peer that joins mid-task.
- The presence line is advisory: it says who is live, not what they
  are doing. The `peer` tool remains the only source of truth for
  status, branches, and messages.
- The cost is one injected line per session plus one per change. A
  machine with many short-lived sessions sees more churn lines; the
  60 s per-peer throttle bounds it, and the line names at most five
  peers with the rest counted so it cannot grow without limit. A
  departure is delayed by the grace window, so a peer that quits is
  heard about up to 15 s late; a peer that reloads is not heard about
  at all, which is the point.
- Presence is a snapshot, not a history. A resumed or forked session
  reads the line its session file already holds, which may be out of
  date; the start announcement restates the current set, so the
  newest line is the authoritative one and older ones are visibly
  superseded. Churn that happens while a session is not running is
  never replayed as an event — only the resulting set is stated.
