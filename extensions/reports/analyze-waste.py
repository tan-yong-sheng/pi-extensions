#!/usr/bin/env python3
"""Deep analysis: token waste, 5000-token limit, retry loops, duration."""
import json, re, sys
from collections import defaultdict, Counter
from datetime import datetime

import os
from pathlib import Path
# Where extract-tool-calls.py wrote the raw dumps. Override with AUDIT_RAW_DIR.
RAW_DIR = Path(os.environ.get('AUDIT_RAW_DIR',
                             str(Path.home() / '.pi/agent/cache/audit')))

OUR_TOOLS = {'todo', 'bg_task', 'subagent', 'schedule_wakeup'}

with open(str(RAW_DIR / 'tool-calls-raw.json')) as f:
    calls_data = json.load(f)
with open(str(RAW_DIR / 'tool-results-raw.json')) as f:
    results_data = json.load(f)

calls = calls_data['calls']
results = results_data
# calls_data['results'] covers every tool (content truncated to 2000 chars);
# results_data only covers OUR_TOOLS with full content.
all_results = calls_data.get('results', {})
our_calls = [c for c in calls if c['toolName'] in OUR_TOOLS]

# === 1. RETRY LOOPS: same tool + same args called multiple times ===
print("=" * 70)
print("RETRY LOOP ANALYSIS: Identical tool calls repeated in same session")
print("=" * 70)

session_calls = defaultdict(list)
for c in our_calls:
    session_calls[c.get('sessionId', '')].append(c)

retry_loops = []
for session, scalls in session_calls.items():
    # Group by (toolName, args_hash)
    call_groups = defaultdict(list)
    for c in scalls:
        args_str = json.dumps(c.get('arguments', {}), sort_keys=True)
        key = (c['toolName'], args_str)
        call_groups[key].append(c)
    
    for (tool_name, args_str), group in call_groups.items():
        if len(group) >= 3:  # 3+ identical calls
            retry_loops.append({
                'session': session,
                'tool': tool_name,
                'args': json.loads(args_str),
                'count': len(group),
                'call_ids': [c['toolCallId'] for c in group],
            })

print(f"Retry loops (3+ identical calls): {len(retry_loops)}")
for rl in retry_loops[:20]:
    print(f"  {rl['tool']} x{rl['count']} in session {rl['session'][:16]}...")
    print(f"    Args: {json.dumps(rl['args'])[:200]}")

# === 2. DURATION ANALYSIS: time wasted on failing calls ===
print("\n" + "=" * 70)
print("DURATION ANALYSIS: Time spent on successful vs failed calls")
print("=" * 70)

# Note: durationMs is in results, not in our extracted data. Let's check.
# We need to re-extract with duration. For now, use timestamp gaps.

# Actually, let's check if we have duration in results
sample_result = next(iter(results.values()), {})
print(f"Result keys: {list(sample_result.keys())}")

# === 3. THE 5000-TOKEN LIMIT: git-repo-gates.ts ===
print("\n" + "=" * 70)
print("5000-TOKEN LIMIT ANALYSIS: git-repo-gates.ts")
print("=" * 70)

# Search for git-related tool calls that might be affected
# git-repo-gates hooks into bash, not a separate tool. But it blocks bash commands.
# Let's look at bash tool calls that mention "file" and "5000" or "token"

bash_calls = [c for c in calls if c['toolName'] == 'bash']
print(f"Total bash calls: {len(bash_calls)}")

# Search for bash commands that might trigger the 5000-token limit
# The limit is on file size when agents try to read/commit large files
# Look for patterns: git add, git commit, cat, read of large files

# Actually, git-repo-gates.ts is a pi extension that hooks bash commands.
# It blocks git commit/push if files exceed 5000 tokens.
# Let's search for bash commands containing "git" and "commit" or "push"

git_commit_calls = [c for c in bash_calls if 'git' in json.dumps(c.get('arguments', {})).lower() and 
                    ('commit' in json.dumps(c.get('arguments', {})).lower() or 'push' in json.dumps(c.get('arguments', {})).lower())]
print(f"Git commit/push bash calls: {len(git_commit_calls)}")

# Search for error results mentioning 5000 or token limit
token_limit_errors = []
for tcid, res in all_results.items():
    content = res.get('content', '')
    low = content.lower()
    if ('5000' in content or 'token limit' in low or 'file limit' in low
            or 'file-token gate' in low or 'pr-size gate' in low
            or 'divergence gate' in low):
        token_limit_errors.append({
            'toolCallId': tcid,
            'isError': res.get('isError', False),
            'content': content[:500],
        })

print(f"Results mentioning 5000/token limit: {len(token_limit_errors)}")
for tle in token_limit_errors[:10]:
    print(f"  Error={tle['isError']}: {tle['content'][:200]}")

# === 4. UNKNOWN ERROR CATEGORY DEEP DIVE ===
print("\n" + "=" * 70)
print("UNKNOWN ERROR CATEGORY: Subagent deep dive")
print("=" * 70)

subagent_calls = [c for c in our_calls if c['toolName'] == 'subagent']
subagent_unknown_errors = []
for c in subagent_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        content = res.get('content', '')
        # Unknown = not matching any of our categories
        if not any(x in content for x in ['task:', 'op=', 'Unknown task', 'Validation failed', 'already running', 'not found', 'permission', 'timeout', 'foreground', 'silent', 'after:']):
            subagent_unknown_errors.append({
                'args': c.get('arguments', {}),
                'error': content[:500],
                'session': c.get('sessionId', '')[:20],
            })

print(f"Subagent unknown errors: {len(subagent_unknown_errors)}")
# Categorize by error message pattern
unknown_patterns = Counter()
for e in subagent_unknown_errors:
    error = e['error']
    if 'Unknown agent:' in error:
        # Extract agent name
        match = re.search(r'Unknown agent: (\S+)', error)
        if match:
            unknown_patterns[f"unknown_agent:{match.group(1)}"] += 1
        else:
            unknown_patterns['unknown_agent'] += 1
    elif 'Unknown model' in error:
        match = re.search(r'Unknown model[:\s]+(\S+)', error)
        if match:
            unknown_patterns[f"unknown_model:{match.group(1)}"] += 1
        else:
            unknown_patterns['unknown_model'] += 1
    elif 'Tool subagent not found' in error:
        unknown_patterns['tool_not_found'] += 1
    elif 'Pi is not ready' in error:
        unknown_patterns['pi_not_ready'] += 1
    elif 'usage limit' in error.lower() or 'ChatGPT' in error:
        unknown_patterns['usage_limit'] += 1
    elif 'sandbox' in error.lower() or 'nono' in error.lower():
        unknown_patterns['sandbox_denied'] += 1
    else:
        unknown_patterns['other'] += 1

print(f"\nUnknown error sub-patterns:")
for pattern, count in unknown_patterns.most_common(20):
    print(f"  {pattern}: {count}")

# Sample some unknown errors
print(f"\nSample unknown errors:")
for e in subagent_unknown_errors[:10]:
    print(f"  Session {e['session']}...")
    print(f"    Args: {json.dumps(e['args'])[:200]}")
    print(f"    Error: {e['error'][:300]}")
    print()

# === 5. TODO UNKNOWN ERRORS ===
print("=" * 70)
print("TODO UNKNOWN ERRORS DEEP DIVE")
print("=" * 70)

todo_calls = [c for c in our_calls if c['toolName'] == 'todo']
todo_unknown_errors = []
for c in todo_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        content = res.get('content', '')
        if not any(x in content for x in ['pending', 'blocked by', 'Task id is required', 'already exists', 'not found', 'invalid', 'expected']):
            todo_unknown_errors.append({
                'args': c.get('arguments', {}),
                'error': content[:500],
                'session': c.get('sessionId', '')[:20],
            })

print(f"Todo unknown errors: {len(todo_unknown_errors)}")
todo_unknown_patterns = Counter()
for e in todo_unknown_errors:
    error = e['error']
    if 'cannot mark' in error.lower() and 'complete' in error.lower():
        todo_unknown_patterns['complete_pending'] += 1
    elif 'cannot mark' in error.lower() and 'start' in error.lower():
        todo_unknown_patterns['start_pending'] += 1
    elif 'Task' in error and 'not found' in error:
        todo_unknown_patterns['task_not_found'] += 1
    elif 'Validation failed' in error:
        todo_unknown_patterns['schema_validation'] += 1
    elif 'unknown action' in error.lower():
        todo_unknown_patterns['unknown_action'] += 1
    else:
        todo_unknown_patterns['other'] += 1

print(f"\nTodo unknown error sub-patterns:")
for pattern, count in todo_unknown_patterns.most_common(10):
    print(f"  {pattern}: {count}")

# === 6. WASTEFUL PATTERNS: bg_task status polling ===
print("\n" + "=" * 70)
print("WASTEFUL PATTERNS: bg_task status polling loops")
print("=" * 70)

# Find sessions with many bg_task status calls
bg_status_by_session = defaultdict(int)
for c in our_calls:
    if c['toolName'] == 'bg_task':
        args = c.get('arguments', {})
        if args.get('action') == 'status':
            bg_status_by_session[c.get('sessionId', '')] += 1

# Top sessions by status calls
print(f"Sessions with most bg_task status calls:")
for session, count in sorted(bg_status_by_session.items(), key=lambda x: -x[1])[:10]:
    print(f"  {session[:20]}...: {count} status calls")

# === 7. TOOL CALL LOOP BLOCKS ===
print("\n" + "=" * 70)
print("TOOL CALL LOOP BLOCKS (extension working as intended)")
print("=" * 70)

loop_blocks = []
for tcid, res in results.items():
    content = res.get('content', '')
    if 'TOOL CALL LOOP' in content:
        loop_blocks.append({
            'toolCallId': tcid,
            'isError': res.get('isError', False),
            'content': content[:500],
        })

print(f"Tool call loop blocks: {len(loop_blocks)}")
for lb in loop_blocks[:5]:
    print(f"  Error={lb['isError']}: {lb['content'][:200]}")
