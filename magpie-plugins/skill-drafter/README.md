# skill-drafter (magpie plugin)

Gives every agent on this machine — Claude Code, Codex, Gemini CLI, Cursor, and
any other harness magpie serves — the same skill-draft tools the Pi extension
(`extensions/skill-drafter.ts`) provides:

| MCP tool | What it does |
|---|---|
| `skill_drafter_skill_draft` | Save a reusable procedure as a reviewable draft |
| `skill_drafter_skill_drafts` | List drafts waiting for review |

There is **no promote tool**, on purpose. Promotion moves a draft into the live
skills directory, where its text becomes instructions that every future agent
session loads. That must stay a human decision, so it exists only as the Pi
command `/skill-promote <name>`. An agent that could draft and promote in one
turn would turn any untrusted page it happened to read into a persistent,
cross-session instruction.

Drafts are written to `<root>/.drafts/<name>/SKILL.md`. The `.drafts` directory
is a dot-directory, which skill loaders skip, so nothing becomes a live skill by
accident. The draft body never touches `~/.pi/agent/skills` or `~/.agents/skills`;
both are refused, including through symlinks.

## Install

```bash
magpie plugin add /path/to/pi-extensions/magpie-plugins/skill-drafter
magpie plugin on skill-drafter
```

The plugin imports the shared logic from `../../extensions/lib/skill-draft.ts`,
so keep this folder inside the repository checkout (do not copy it elsewhere).

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `SKILL_DRAFTER_ROOT` | `~/tan-yong-sheng/skills` | Root of the global skills folder |
| `PI_SKILL_DRAFTER_ROOT` | — | Same meaning; accepted so both sides agree |

Both names are read, `SKILL_DRAFTER_ROOT` first, matching the Pi extension. Set
neither and both sides use `~/tan-yong-sheng/skills`, so they always see the
same drafts.

## Relationship to memory

This plugin is skills-only, by design. Facts, decisions and preferences belong
in ai-memory / magpie memory; `skill_draft` is for procedures that have to be
re-derived (steps, commands, pitfalls, verification).
