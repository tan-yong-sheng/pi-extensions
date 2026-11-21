# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual strings used in this repo's issue tracker.

## How labels are recorded here

The tracker is local markdown, so there are no labels on a server. Each issue
file carries the role in its front matter instead:

```markdown
Status: ready-for-agent
Category: bug
```

- `Status:` records the **state** role, near the top of the file.
- `Category:` records the **category** role. Every triaged issue carries
  exactly one category and one state.
- `Category:` is distinct from the `Type:` line that `/wayfinder` uses on
  its decision tickets (`research`/`prototype`/`grilling`/`task`). Do not
  reuse one for the other.

## State roles

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

## Category roles

| Label in mattpocock/skills | Label in our tracker | Meaning                            |
| -------------------------- | -------------------- | ---------------------------------- |
| `bug`                      | `bug`                | Something is broken                 |
| `enhancement`              | `enhancement`        | New feature or improvement          |

## State transitions

An issue with no `Status:` line is untriaged and goes to `needs-triage`
first - except an unclaimed `/wayfinder` ticket, which the frontier scan in
`issue-tracker.md` picks up on its own. From there it moves to `needs-info`,
`ready-for-agent`,
`ready-for-human`, or `wontfix`. `needs-info` returns to `needs-triage`
once the reporter replies. The maintainer can override at any time; flag
transitions that look unusual and ask before proceeding.

Edit the "Label in our tracker" column to match whatever vocabulary you
actually use.
