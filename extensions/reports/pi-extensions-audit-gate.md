# Pi Extensions Audit: Token Waste and the File-Size Gate

**Companion to** `pi-extensions-audit.md` (tool failure analysis and recommendations).
**Data window:** last 90 days of Pi sessions (1125 sessions).

---

## 1. Token Waste Analysis

### 1.1 Retry Loops (3+ identical calls)

**Total:** 229 retry loops found across all sessions.

#### Worst Offenders

| Session | Tool | Count | Pattern |
|---|---|---|---|
| `01a14010-1236` | `subagent` | 14x | Empty args `{}` repeated 14 times |
| `01a0811a-02fe` | `bg_task` | 9x | Same `orca-ide orchestration check` command |
| `01a13ed9-54ec` | `bg_task` | 7x | `bg_task action=status id=pueue:226` polling |
| `01a1d550-1a91` | `todo` | 247x | Massive todo churn (109 unique arg sets) |
| `01a1c451-0120` | `todo` | 77x | Todo churn (37 unique arg sets) |

#### Analysis

**`subagent` empty args loop (14x):** The LLM called `subagent` with `{}` 14 times in one session. Each call failed schema validation. This is pure token waste - 14 failed calls with no progress. The loop detector should have caught this but didn't because the args were identical and the error was the same.

**`bg_task status` polling (7x+):** The LLM polled `bg_task action=status` 7+ times for the same task ID. This is the "keep checking if it's done" anti-pattern. The tool has `action=wait` specifically for this, but the LLM doesn't use it.

**`todo` churn (247x):** One session had 247 todo calls with 109 unique argument sets. This suggests the LLM was constantly adding/completing/cancelling tasks, possibly in a loop or with poor planning.

### 1.2 Tool Call Loop Blocks (Extension Working)

The `bg_task` extension blocked 32 instances of repeated identical calls. This is the loop detector working as intended. Without it, these would have been 32+ wasted tool calls.

### 1.3 Estimated Token Waste

These are repeated calls, not proven waste. The agent may be polling for state changes or retrying after transient errors.

Based on the data:
- **Retry loops:** 229 loops x average 4 calls x ~200 tokens/call = ~183,200 tokens (upper bound, not all are waste)
- **Subagent empty args:** 14 calls x ~100 tokens = ~1,400 tokens (symptomatic of schema confusion, not just waste)
- **Todo churn:** 247 calls x ~150 tokens = ~37,000 tokens in one session (may be legitimate task management)
- **Bg_task polling:** 32 blocked loops x ~200 tokens = ~6,400 tokens saved by loop detector

**Total estimated waste:** ~220,000 tokens across 90 days from retry loops alone (upper bound).

---


## 2. The 5000-Token File-Size Gate (git-repo-gates.ts)

### 2.1 How It Works

The `git-repo-gates.ts` extension intercepts `git commit` and `git push` bash commands. For commits, it checks staged files against a 5000-token limit (bytes/4 = 20000 bytes per file). Files over the limit are blocked when new, when they cross the limit, or when a legacy file grows by more than 512 bytes. Growth within 512 bytes is allowed with a warning (ratchet).

### 2.2 Gate Fire Analysis

**Total gate blocks found:** 51 across 18 sessions (session log).

| Gate | Blocks |
|---|---|
| `file_token` (5000-token file limit) | 21 |
| `pr_size` (PR size limit) | 27 |
| `divergence` (branch vs base) | 3 |

#### Agent Response to a file-token block

| Response | Count | Evidence |
|---|---|---|
| No further edit to the flagged file | 5 | the block was enough to change the agent's plan |
| Edited a different file | 1 | usually the extracted module |
| Re-staged the SAME file and committed | 8 | candidate bypass attempts |
| Re-staged the SAME file, no commit seen | 4 | candidate bypass attempts |
| Edited the flagged file | 2 | candidate bypass attempts |
| Trimmed in place | 1 | candidate bypass attempts |

11 of the 21 file-token blocks were redundant: the same file was blocked 2+ times in the same session (worst: `remote-agent-bootstrap/scripts/verify-fleet.sh`, 4 blocks). 6 (session, file) pairs had repeat blocks.

#### Key Finding: the gate CAN be bypassed, and it was

The gate reads the **staged index** at the moment the `git commit` command fires. So this passes the gate:

```
git add extensions/scheduler.ts && git commit -m "..."
```

The handler sees the index as it was before the `add`, so the oversized file is not in it and nothing is blocked. `git add x` followed by a *separate* `git commit` is blocked correctly.

This is not hypothetical - it is in our own history. Git history on `main` was scanned for every commit since the gate shipped (`fce836d`, 2026-11-20; 33 commits), comparing each file's size at HEAD vs in its parent:

**Commit that CROSSED the 5000-token limit (1 on main):**

| Commit | Date | File | Tokens |
|---|---|---|---|
| `34fddd77a` | 2026-11-24 | `extensions/scheduler.ts` | 4358 -> 5316 |

Three additional crossings exist on other branches (not merged to main): `195e52424` (`remote-agent-bootstrap/scripts/teardown.sh`), `19c8de26e` (`extensions/scheduler.ts`), `3a708f277` (`remote-agent-bootstrap/status.sh`).

**Files that landed NEW and over the limit (11 on main, across 2 commits):** `d710e4648` (2026-11-22) landed 10 of them, including `remote-agent-bootstrap/providers/instabox.sh` (17,636 tokens), `remote-agent-bootstrap/deploy.sh` (11,515), `remote-agent-bootstrap/GUIDE.md` (8,278), `remote-agent-bootstrap/docs/ADR-004-user-surface.md` (5,886), plus `fce836d92` landing `extensions/lib/repo-gates.ts` (5,034).

**Scale of the exposure:** 2,316 bash calls in the session log do `git add ... && git commit` in one command, covering 1,788 distinct paths (19 use `git add -A`/`.`/`--all`). 29 of those calls staged a path the gate had blocked earlier in the same session. The gate protects none of those.

#### Key Finding: legacy oversized files are a ratchet

Files already over the limit at HEAD are **blocked** if they grow by more than 512 bytes, and **warned** if they grow within 512 bytes. That is working as designed, but it means 69 paths are currently above the limit at HEAD (59 of them were already over the limit when the gate shipped in `fce836d`, so the legacy tolerance applies to them), and 6 commits on main grew a legacy file past the 512-byte tolerance (potential bypasses). The ratchet is a debt accumulator with no repayment path.

#### Example Compliance Pattern

From session analysis:
```
Agent: Gate: verify-fleet.sh can't grow past 5000 tokens. Moving the pairing logic into a lib module.
Agent: [creates lib/pairing.ts, reduces verify-fleet.sh below limit]
Agent: [git add, git commit succeeds]
```

This is the desired behavior. Whether it is the majority behavior is **not established** by the transcripts: 12 of the 21 file-token blocks are followed by another `git add` of the flagged file, and `analyze-bypass.py` never checks whether that file ended below the limit, so a split-then-commit and a bypass look identical in the log. What git history does establish is narrower - see the bypass finding above.

---


---
