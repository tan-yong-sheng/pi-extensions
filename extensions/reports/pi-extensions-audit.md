# Pi Extensions Audit: Past 90 Days of Session Mining

**Report date:** 2026-11-25
**Data window:** Last 90 days (1125 sessions, 1599 MB of JSONL transcripts)
**Scope:** Our own (non-third-party-managed) Pi extensions only
**Tools analyzed:** `todo`, `bg_task`, `subagent`, `schedule_wakeup` (the 4 tools our extensions register via `pi.registerTool`)
**Companion report:** `pi-extensions-audit-gate.md` (token waste + the 5000-token file-size gate)

---

## Executive Summary

| Extension Tool | Calls | Sessions | Errors | Error Rate | Verdict |
|---|---|---|---|---|---|
| `subagent` | 1,808 | 195 | 302 | **16.7%** | NEEDS WORK |
| `todo` | 2,261 | 70 | 207 | **9.2%** | NEEDS WORK |
| `bg_task` | 7,052 | 337 | 101 | **1.4%** | HEALTHY |
| `schedule_wakeup` | 178 | 48 | 1 | **0.6%** | HEALTHY |

**Key findings:**
1. `subagent` has the highest failure rate (16.7%), driven by schema validation errors (LLM passes `prompt=` instead of `task=`), unknown agent/model names, and silent dispatch misuse.
2. `todo` failures are dominated (79%) by the ANTI-BATCHING RULE violation: agents try to `complete` tasks that are still `pending` without calling `start` first.
3. `bg_task` is the healthiest tool (1.4% error rate). Its 32 "tool_call_loop_blocked" errors are the extension's loop detector working as intended, not failures.
4. The 5000-token file-size gate (git-repo-gates.ts) fired 51 times across 18 sessions in the session log (21 file-token, 27 PR-size, 3 divergence). Whether agents comply is **not** established by the transcripts: 12 of the 21 file-token blocks are followed by another `git add` of the flagged file, and nothing checks whether that file ended below the limit, so a split-then-commit and a bypass look identical in the log. See `pi-extensions-audit-gate.md`.
5. **The gate has a real bypass, and it was used.** (details in `pi-extensions-audit-gate.md`) `git add x && git commit` in a single bash command defeats the gate entirely, because the handler reads the staged index before the `add` runs. Git history confirms it: 1 commit on `main` crossed the 5000-token limit and 11 new oversized files were landed across 2 commits. 2,316 such one-command add+commit calls appear in the session log, 29 of which staged a path the gate had blocked earlier in the same session.
6. Token waste: 229 retry loops (3+ identical tool calls) found. These are repeated calls, not proven waste - the agent may be polling for state changes or retrying after transient errors. Worst patterns: `subagent` called 14x with empty args, `bg_task status` polled 7+ times in a row.

---

## 1. Tool Failure Analysis

### 1.1 `subagent` (16.7% error rate) - HIGHEST PRIORITY

**Total:** 1,808 calls, 302 errors across 195 sessions.

#### Failure Categories

| Category | Count | % of Errors | Root Cause |
|---|---|---|---|
| `unknown` | 112 | 37% | Catch-all: tool-not-found in some harness contexts, unclassified errors |
| `schema_validation` | 86 | 28% | LLM passes `prompt=` instead of `task=`, or empty arguments object |
| `agent_not_found` | 49 | 16% | LLM uses non-existent agent names ("general", "researcher") |
| `invalid_model` | 24 | 8% | Model validation failures (includes `model: inherit` before 2026-11-05 fix) |
| `silent_dispatch_error` | 12 | 4% | `onCompletion: silent` used without `after:` dependencies |
| `missing_task_param` | 10 | 3% | `task=` is required when dispatching |
| `permission_denied` | 4 | 1% | nono sandbox denials, ChatGPT usage limits |
| `control_op_missing_params` | 2 | 1% | `op=steer` missing `message=` |
| `unknown_task_id` | 1 | <1% | `op=read` with unknown task id |
| `invalid_op_value` | 1 | <1% | Invalid `op=` value |
| `tool_unavailable` | 1 | <1% | "Tool subagent not found" in some contexts |

#### Detailed Patterns

**Pattern A: `prompt=` vs `task=` confusion (86 errors)**
The LLM frequently passes `prompt=` instead of the required `task=` parameter. The schema requires `task` as a string. Error message: `"task: must have required properties task"`.

Example args that failed:
```json
{"agentInline": "{...}", "background": "True"}  // missing task=
{"agent": "reviewer", "prompt": "Review this code..."}  // wrong param name
```

**Pattern B: Unknown agent names (49 errors)**
The LLM hallucinates agent names not in the available list. Common invalid names:
- `general` (should be `general-purpose`)
- `researcher` (not a registered agent)
- `verifier` (not always available)

Error message: `"Unknown agent: general. Use one of: scout, explore, planner, reviewer, ..."`

Note: `worker` IS a built-in agent (registered in subagent.ts), so it is not an error.

**Pattern C: `model: inherit` misuse (RESOLVED)**
The LLM passed `model: inherit` thinking it means "use parent model". This caused 9 errors, all before 2026-11-05. Fixed in commit `04b5611` ("normalize inherit model string to undefined in subagent model resolution"). The current code accepts `model: inherit` as a valid value meaning "omit model param".

**Pattern D: Silent dispatch without dependencies (12 errors)**
The LLM uses `onCompletion: silent` without `after:` dependencies. The tool correctly rejects this: `"onCompletion silent with no after: deps is refused at plan time -- silent is for chain middles only"`.

**Pattern E: Empty arguments (seen in retry loops)**
The LLM sometimes calls `subagent` with `{}` (empty args), triggering schema validation errors. This happened 14x in one session.

#### Fix Suggestions for `subagent`

1. **Add `prompt` as an alias for `task`** in the schema. The LLM consistently uses `prompt=` because that's the natural language for "what to do". Accept both, with `task` taking precedence.
2. **Improve error messages** to include the full list of valid agent names and a concrete example of a valid call. (Fuzzy matching for agent names is a nice-to-have, but `worker` is already a built-in agent and the error message already lists valid names.)
3. **`model: inherit` is already fixed** (commit `04b5611`, 2026-11-05). No action needed.
4. **Add a `--dry-run` or validation mode** that the LLM can call to check its arguments before dispatching.

---

### 1.2 `todo` (9.2% error rate)

**Total:** 2,261 calls, 207 errors across 70 sessions.

#### Failure Categories

| Category | Count | % of Errors | Root Cause |
|---|---|---|---|
| `complete_before_start` | 163 | **79%** | ANTI-BATCHING RULE violation: `complete` on `pending` tasks |
| `missing_task_id` | 24 | 12% | Using `ids` array with `complete` instead of `id` |
| `task_not_found` | 9 | 4% | Trying to start/complete tasks that don't exist |
| `schema_validation` | 5 | 2% | Invalid `action` values (see Pattern C) |
| `blocked_dependency` | 3 | 1% | Trying to start blocked tasks |
| `unknown` | 3 | 1% | Miscellaneous (2x "already completed", 1x loop-detector block) |

#### Detailed Patterns

**Pattern A: Complete-before-start (163 errors, 79% of all todo errors)**
This is the dominant failure. The tool enforces an ANTI-BATCHING RULE: you cannot mark a task as `complete` while it is still `pending`. You must call `start` first. The LLM violates this constantly.

Error message: `"Cannot mark task as completed while it is still pending. You MUST start the task first via 'start', perform the concrete work, and only then call 'complete'."`

This is actually the tool working as intended - it's preventing the LLM from marking tasks complete without doing the work. But the high error rate suggests the LLM doesn't read or remember the rule.

**Pattern B: `ids` array vs `id` (24 errors)**
The LLM passes `ids: [1, 2, 3]` with `action: complete`, but the tool expects `id: 1` for single-task operations. The `ids` array is only valid for `start` (batch start). Error: schema validation failure.

**Pattern C: Invalid `action` values (5 errors)**
The LLM tries invalid action values. `action: list` IS valid in the current extension (the schema accepts `list`, `add`, `start`, `complete`, `cancel`, `clear`; `list` was added in `e510e78`, 2026-11-18). 3 of the 5 errors are `action: list` calls from sessions that ran an older build whose enum did not yet include `list`. The other 2 are `action: in_progress` (not a valid action) and an `action: add` call whose `blockedBy` entries were objects instead of numbers.

#### Fix Suggestions for `todo`

1. **Relax the ANTI-BATCHING RULE for `complete`**: allow `complete` on `pending` tasks but emit a warning. The current hard block causes 79% of todo errors. The rule is good in principle but the LLM clearly doesn't internalize it from the tool description alone.
2. **Accept `ids` array for `complete`**: if the LLM passes `ids: [1,2,3]`, complete all of them. This is a natural batch operation.
3. **Add `action: status`** that shows task states without modifying them (`list` already exists and returns the full task list).
4. **Improve error messages** to include a concrete example of the correct call sequence.

---

### 1.3 `bg_task` (1.4% error rate) - HEALTHY

**Total:** 7,052 calls, 101 errors across 337 sessions.

#### Failure Categories

| Category | Count | % of Errors | Root Cause |
|---|---|---|---|
| `tool_call_loop_blocked` | 32 | 32% | Loop detector catching repeated identical calls (WORKING AS INTENDED) |
| `malformed_json` | 10 | 10% | LLM generating invalid JSON in arguments |
| `schema_validation` | 10 | 10% | Invalid action values, missing required fields |
| `task_not_found` | 8 | 8% | "Tool bg_task not found" in some contexts |
| `task_cancelled` | 7 | 7% | Waiting on cancelled tasks |
| `invalid_action_value` | 7 | 7% | `action: log` instead of `status`, `onCompletion` typos |
| `duplicate_command` | 4 | 4% | Already running command |
| `unknown` | 23 | 23% | Miscellaneous (see below) |

#### Detailed Patterns

**Pattern A: Tool call loop blocks (32 errors) - WORKING AS INTENDED**
The extension's loop detector blocked 32 instances of repeated identical `bg_task` calls. This is the extension preventing token waste, not a failure. Examples:
- `bg_task action=status id=pueue:226` called 7x in a row
- `bg_task action=start command="orca-ide orchestration check..."` called 9x

**Pattern B: `onCompletion` typos (7 errors)**
The LLM generates invalid `onCompletion` values:
- `follow-upfollow-up` (doubled)
- `follow-upall`
- `follow-upidle`
- `follow-up ` (trailing space)

Error: `"onCompletion must be one of: silent, follow-up"`

**Pattern C: `action: log` instead of `status` (part of 7)**
The LLM tries `action: log` to get task logs, but the correct action is `status` with `logLines` parameter. Error: invalid action value.

**Pattern D: Malformed JSON (10 errors)**
The LLM generates syntactically invalid JSON in the `command` or `arguments` field. Error: `"Invalid arguments: not valid JSON"`.

#### Fix Suggestions for `bg_task`

1. **Add `action: log` as an alias** for `status` with `logLines=50`. This is a natural action name the LLM reaches for.
2. **Accept `onCompletion` case-insensitively and with fuzzy matching**: `follow-upfollow-up` -> `follow-up`, `followup` -> `follow-up`.
3. **Add `action: logs`** (plural) as another alias.
4. **Improve JSON validation error messages** to show the exact syntax error and a corrected example.

---

### 1.4 `schedule_wakeup` (0.6% error rate) - HEALTHY

**Total:** 178 calls, 1 error across 48 sessions.

The single error was a missing `prompt` parameter. This tool is the most reliable of the four.

---

## 3. Cross-Cutting Issues

### 3.1 Schema Validation is the #1 Failure Mode

Across all tools, schema validation errors account for:
- `subagent`: 86 errors (28% of subagent errors)
- `todo`: 5 errors (2% of todo errors)
- `bg_task`: 10 errors (10% of bg_task errors)

The LLM consistently struggles with:
- Parameter naming (`prompt` vs `task`)
- Enum values (`onCompletion` typos)
- Required vs optional parameters
- Array vs single value (`ids` vs `id`)

### 3.2 The ANTI-BATCHING RULE is Too Strict

The `todo` tool's ANTI-BATCHING RULE (cannot complete pending tasks) causes 79% of todo errors. While the rule is well-intentioned, the LLM clearly doesn't internalize it. Consider relaxing it or providing better upfront guidance.

### 3.3 Loop Detector is Essential

The `bg_task` loop detector caught 32 wasteful loops. Without it, token waste would be significantly higher. This validates the extension's design.

### 3.4 Agent Name Hallucination

The LLM frequently invents agent names (`general`, `researcher`, `worker`) that don't exist. The error messages do list valid names, but the LLM doesn't always read them. Fuzzy matching or aliases would help.

---

## 4. Recommendations (Prioritized)

### P0: Close the same-command bypass in the file-size gate (most severe finding)

Full analysis in `pi-extensions-audit-gate.md`.

The gate reads the staged index at commit time, so `git add x && git commit` in one bash command defeats it. 1 commit on `main` crossed the limit and 11 new oversized files were landed across 2 commits; 2,316 such calls are in the session log, 29 of which staged a path the gate had blocked earlier in the same session.

Suggested fixes, cheapest first:
1. **Make the gate index-independent.** Instead of reading the staged index, compute the size of the files the commit *would* contain: the staged index **plus** any path mentioned in `git add` within the same command. That closes the gap without changing the command shape agents use.
2. **Reject the compound form outright.** If a `git commit` command also contains `git add`, block it with a message telling the agent to run `git add` and `git commit` as two separate commands. Cheap, but it teaches a new habit.
3. **Re-run the gate after the commit lands** (post-commit check) and warn on the pushed commit, so a bypass is at least visible.
4. **Report the legacy ratchet.** 59 paths were already over the limit when the gate shipped (`fce836d`) and are still over it at HEAD (69 total over the limit at HEAD, 10 added since); the legacy tolerance lets them keep growing by up to 512 bytes without a block, so they have no repayment path. Surface them in `git-repo-gates.ts` status output so the debt is visible.

Also: the loop detector for `bg_task` is essential and should stay.

### P1: Fix `subagent` schema validation (86 errors)
- Add `prompt` as alias for `task`
- ~~Accept `model: inherit`~~ (already fixed in commit `04b5611`, 2026-11-05)
- Improve error messages with concrete examples
- ~~Add fuzzy matching for agent names~~ (`worker` is already a built-in agent; error messages already list valid names)

### P2: Relax `todo` ANTI-BATCHING RULE (163 errors)
- Allow `complete` on `pending` with warning instead of hard block
- Accept `ids` array for batch complete
- Add `action: list` and `action: status`

### P3: Improve `bg_task` action aliases (17 errors)
- Add `action: log` / `action: logs` aliases
- Fuzzy-match `onCompletion` values
- Better JSON error messages

### P4: Reduce retry loops (229 loops)
- Add session-level loop detection for ALL tools, not just bg_task
- The subagent empty-args loop (14x) should have been caught
- Consider adding a "you've called this 3 times with same args" warning

---

## 5. Appendix: Methodology

### Data Extraction
- Scanned 1125 session files in `[REDACTED-HOME]/.pi/agent/sessions/` (last 90 days)
- Extracted 179,086 total tool calls
- Filtered to 11,299 calls from our 4 extension tools
- Extracted 149,249 tool results with error flags

### Scripts Used
All scripts live in `extensions/reports/` and read the raw dumps from
`[REDACTED-HOME]/.pi/agent/cache/audit/` (override with `AUDIT_RAW_DIR`).

- `extract-tool-calls.py`: Extracted tool calls and results from JSONL sessions
- `analyze-failures.py`: Per-tool error rate and category analysis
- `analyze-deep.py`: Deep dive into subagent, todo, bg_task failure patterns
- `analyze-waste.py`: Retry loop and token waste analysis
- `find-gate-hits.py`: Searched for git-repo-gates.ts block messages
- `analyze-gate-blocks.py`: Counted real gate block events by gate type (file_token / pr_size / divergence) and session
- `analyze-bypass.py`: Classified what the agent did after each file-token block (no edit / other file / re-staged same file) and whether a commit followed
- `analyze-retry-outcome.py`: Found redundant repeat blocks (same file blocked 2+ times in one session)
- `analyze-same-command-gap.py`: Counted bash calls that do `git add ... && git commit` in one command (the bypass shape)
- `scan-history-oversized.py`: Ground truth from git history - every commit since the gate shipped, compared each file's size at HEAD vs its parent, to separate genuine limit crossings from files that were already over the limit

### Limitations
- Analysis is based on tool call records, not full conversation context
- Some "unknown" error categories may contain misclassified patterns
- Token waste estimates are approximate (based on average call sizes)
- The 5000-token gate analysis counts block events, not every gate interaction
- Gate bypasses were established from **git history** (size at HEAD vs parent), not from transcript text, so the number is exact rather than inferred
- The first pass of this analysis reported "102 blocks / 16 sessions" and "no bypass attempts"; that came from loose prose matching and was wrong. The numbers above come from structured event matching plus git-history ground truth.
