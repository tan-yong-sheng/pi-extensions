# ADR-0003: Vendored inline skill picker as a flat extension file

Status: accepted (2026-11-20)
Scope: `extensions/skill-inline-autocomplete.ts`, `README.md`, `.fallowrc.json`

## Context

The upstream skill picker `zereight/pi-skill-inline-autocomplete` (178 lines,
MIT) predates Pi 1.5: it reads skills itself via `loadSkills` and parses
`settings.json` for skill paths, and it never auto-triggers mid-line because
Pi's editor refuses `/` as an autocomplete trigger character
(`setAutocompleteTriggerCharacters` skips it explicitly). The maintained
alternative, `datspike/pi-inline-slash-extension` (0.2.2), covers slash
commands, skills, prompt templates, *and* file/folder path completion — more
than this repo wants — and forces mid-line triggering by subclassing the
editor.

Pi's extension loader auto-loads direct `*.ts` files under
`~/.pi/agent/extensions/`, so the picker ships as a flat file rather than a
subdirectory or package.

`@tmustier/pi-queue-steer` was considered for vendoring alongside it, but its
single-file flattening is ~52 KB, far over this repo's 5000-token-per-file
gate, and no zero-divergence split exists (the extension function body alone
exceeds the limit). It stays as an npm package / local untracked file and is
out of scope for this ADR.

## Decisions

**1. The picker is rewritten, not copied.** Skills come from
`pi.getCommands()` (entries with `source === "skill"`, name stripped of the
`skill:` prefix) instead of `loadSkills` + settings parsing, so the picker
cannot drift from the command catalog Pi actually exposes. Suggestions use
`fuzzyFilter` from `@earendil-works/pi-tui`, value `/skill:<name>`,
delegating to the wrapped provider for line-0 slash context and for any
non-matching token.

**2. Mid-line triggering uses editor-factory composition, not a subclass.**
The file installs itself through `ctx.ui.getEditorComponent()` /
`setEditorComponent()`, tagging the wrapper with
`Symbol.for("@tmustier/pi-editor-features")` — the protocol used by
`@tmustier/pi-queue-steer` — so the two wrappers stack in either load order
and unwrap on `session_shutdown`. After each `handleInput`, if the cursor
sits in a mid-line `/...` token, the wrapper calls the editor's runtime hooks
(`tryTriggerAutocomplete` to open, `updateAutocomplete` to refresh,
`isShowingAutocomplete` to pick). Those hooks are not in the public type
declarations; the code guards on their presence and degrades silently to
Tab-only completion if a future Pi removes them.

**3. Inline `/` never yields file/folder suggestions.** The core
`CombinedAutocompleteProvider` falls through to path completion for any
token containing `/`, so a naive delegate would offer files mid-sentence.
The picker returns `null` (no suggestions) for slash tokens that match no
skill, and implements `applyCompletion` locally for inline tokens. Absolute
paths remain reachable through the core `@` trigger, which is untouched.

**4. No inline skill expansion — deliberately.** Pi core expands `/skill:`
only at the start of a message (`_expandSkillCommand`). A mid-line
`/skill:name` is submitted literally. We considered rewriting submitted text
via the public `api.on("input")` transform (the datspike approach) and
decided against it: `formatSkillsForPrompt` already injects every skill's
name, description, and location into the system prompt with an instruction
to read the skill file, so the model self-serves the body with one tool call;
unconditional expansion would rewrite prompts and inject skill bodies for a
failure we have not observed. Revisit only if the model is seen referencing
a skill without loading its file.

## Consequences

- Any future extension that wraps the editor component must follow the same
  get/wrap/tag/set protocol or it will silently replace (or be replaced by)
  these wrappers.
- The private editor hooks are the one non-public dependency; the guard
  makes removal a graceful degradation, not a break.
- `@tmustier/pi-queue-steer` remains an npm package (or local untracked file)
  and is unaffected by this change.
