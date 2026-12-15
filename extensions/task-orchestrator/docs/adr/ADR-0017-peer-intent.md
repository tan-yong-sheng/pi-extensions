# ADR-0017: A peer publishes an intent

Status: accepted (2026-12-01)
Scope: `task-orchestrator` extension — the peer registration
(`peer/protocol.ts`, `peer/registry.ts`, `peer/service.ts`), the intent
seam (`peer/intent.ts`, `peer/intent-store.ts`), and the denied-path
filter (`peer/denied-path.ts`)

## Context

**The status is a phase, not a subject.** A peer registration carries
`status: "idle" | "busy"`. That says the peer is doing something, not
what. The one-line status ADR-0011 added rides the *idle notify*, so it
reaches a peer only at the moment the peer goes idle, and it is dropped
from the registration the next poll overwrites. A watcher looking at the
peer list sees "busy" for a turn and nothing at all afterwards.

What a watcher actually wants is the answer to "what is that session
doing right now?" — and the session knows it. The assistant wrote a
first line describing its own work, and the tools it ran named the
files it touched. Both are already in the process.

## Decision

**An intent rides the registration.** `Peer` gains an optional
`intent?: { label, paths?, at }`.

- The label is the first line of the assistant's own last text in the
  turn — the model's own description of its work, cleaned to one line.
  It is the same text ADR-0011 already puts on the idle notify, taken
  from the same place.
- The paths are the files the turn's `read`, `write` and `edit` calls
  touched, resolved against the session's cwd. They are a rolling
  window over the last turns: a turn that touches no file does not erase
  the files the session was working on, and a turn that touches files
  but says nothing adds them all the same.

**Only labels and paths cross.** No command, no tool argument body, no
environment value and no prompt body ever rides an intent. The label is
the assistant's own first line, the paths are the files its tools named,
and nothing else is read. The denied-path denylist that governs the
collision write log governs the intent too (ADR-0013): the filter runs
at the last point before the registration is written, so a denied path
never reaches the file.

A path is copied verbatim, never cleaned: truncating it would cut the
basename the denylist matches on and publish a prefix of a secret
instead, and collapsing its whitespace would name a different file. A
path that is too long, carries a control character, or resolves past the
bound the reader enforces is dropped rather than rewritten. Denied
segments compare case-insensitively, because macOS and Windows resolve
paths that way, and a denied *file* name is matched on the basename, so
an ordinary directory called `credentials` is not hidden.

The denylist moves out of the collision guard into its own module,
`peer/denied-path.ts`. The collision guard re-exports it, so its own
callers are unaffected, and the intent can filter with it without
pulling the collision guard — and the registry — along.

**An unchanged intent does not rewrite the registration.** The file is
read by every peer on every poll. The comparison ignores the timestamp,
so a turn that says the same words about the same files is not a change.

**Bounds are enforced twice.** `validIntent` rejects a malformed intent
in a registration read from disk (label at most 120 code points and free
of control characters, at most 5 paths, each at most 200 code points and
free of control characters, a real timestamp); `cleanIntent` normalizes
before publication. A malformed intent rejects the *whole* registration,
not just the field: the peer is reported invalid and drops out of
listings until it republishes. That is the cost of treating the field as
part of the registration, and it is why the bounds are mirrored on the
writing side. The field is optional, so a registration written by a
build without it still reads as valid — the wire version, the
registration protocol and the capability string are unchanged.

**An aborted turn publishes no intent.** A turn that was cut off — the
model stopped mid-sentence — did not finish its work, and its message
was cut off with it. The label it would have published describes work
that never completed, so it is not published. The files stay: a tool
that ran really did touch its file, so that work is this session's work
and the file remains in the window.

The live publication is retracted. The assistant's first line reaches
the peer *during* the turn, before the turn settles, so a cut-off turn
has already put its label on the peer's registration. The retraction
restores what the peer saw before the turn: the store remembers the
label and the path window at the turn's first publication, puts them back, and
re-adds the files the aborted turn's tools really touched. The snapshot
lives in the store, not in the wiring, because by the time the turn is
known to have been cut off the wiring's own state no longer says what
the peer saw.

The snapshot is taken at the turn's *first publication*, not at the
turn's start. A turn can begin while the peer service is down, and
there is nothing to snapshot through then. The state to restore is the
state the peer saw before this turn's work reached it, so the snapshot
belongs to the turn that published, not to the turn that started.

The aborted turn's own files are handed to the store explicitly. The
store cannot guess them from the published intent: a turn that said
nothing published no paths, and its files are still this session's work
because the tools that touched them really ran.

A turn that was cut off leaves an earlier turn's waiting intent alone.
Each pending intent remembers the turn it came from, so the abort takes
only its own. There is one waiting intent per turn, not one slot for
the session: a live update in a later turn must not overwrite an
earlier turn's work, and an aborted turn must not take an earlier
turn's work with it.

The retraction says what the registration must carry now, and the four
answers are told apart: *clear* (nothing was published before the turn,
so the peer must not be left with the cut-off label), *restore* (the
label the peer saw before the turn goes back), *move* (the label stands,
but the aborted turn's own files joined the window, so the peer has to
be told that the window moved), and *keep* (the registration stands
unchanged). "Nothing to restore" and "the restored intent is
already what the peer shows" are different answers, and treating them as
one erased a peer's intent that was never in question.

The *move* outcome carries the intent it moved to. It is published like
any other intent: the peer reads the same label and the same window,
now with the aborted turn's files in it. A *move* is a publication, not
a retraction, so it goes to the peer through the same path an intent
does and it is ordered with the other work by the turn it belongs to.

A window that moves without a label standing is not a *move*. There is
no intent to move, so the peer has nothing to read yet, and the files
stay in the window until a turn publishes a label that carries them.
A window change is published on its own only when the peer already
knows the label: the peer is told about the new window because it is
still reading the same work under that label.

## Consequences

- A peer sees what the other sessions are working on without asking.
- A denied path never reaches a shared log through either surface: the
  collision write log and the intent use one filter.
- The intent is bounded twice over, so a hostile or buggy peer cannot
  push unbounded text into a peer's listing.
- The field is optional, so a build without it still reads a
  registration written by a build with it, and vice versa. The wire
  version, the registration protocol and the capability string are
  unchanged.
- A peer never reads a cut-off turn's label as this session's
  description of its work: the aborted turn publishes none, and the
  live one is retracted.
