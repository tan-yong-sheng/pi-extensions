#!/usr/bin/env python3
"""Deep analysis of subagent and todo failures."""
import json, re
from collections import defaultdict, Counter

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
our_calls = [c for c in calls if c['toolName'] in OUR_TOOLS]

# === SUBAGENT DEEP DIVE ===
print("=" * 60)
print("SUBAGENT FAILURE ANALYSIS")
print("=" * 60)

subagent_calls = [c for c in our_calls if c['toolName'] == 'subagent']
subagent_errors = []
for c in subagent_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        subagent_errors.append({
            'call': c,
            'result': res,
            'args': c.get('arguments', {}),
        })

print(f"Total subagent calls: {len(subagent_calls)}")
print(f"Total errors: {len(subagent_errors)}")

# Categorize subagent errors
error_cats = Counter()
error_examples = defaultdict(list)
for e in subagent_errors:
    content = e['result'].get('content', '')
    args = e['args']
    
    # Categorize
    cat = 'unknown'
    if 'task= is required' in content:
        cat = 'missing_task_param'
    elif 'Tool subagent not found' in content:
        cat = 'tool_unavailable'
    elif 'Unknown agent:' in content:
        cat = 'agent_not_found'
    elif 'Unknown model' in content:
        cat = 'invalid_model'
    elif 'op=steer requires' in content or 'op= needs an id=' in content:
        cat = 'control_op_missing_params'
    elif 'Unknown task id' in content:
        cat = 'unknown_task_id'
    elif 'Validation failed' in content:
        cat = 'schema_validation'
        # Extract which field failed
        if 'op:' in content and 'expected one of' in content:
            cat = 'invalid_op_value'
        elif 'agent:' in content:
            cat = 'invalid_agent_name'
        elif 'model:' in content:
            cat = 'invalid_model'
    elif 'already running' in content.lower():
        cat = 'already_running'
    elif 'not found' in content.lower():
        cat = 'agent_not_found'
    elif 'permission' in content.lower() or 'denied' in content.lower():
        cat = 'permission_denied'
    elif 'timeout' in content.lower():
        cat = 'timeout'
    elif 'foreground limit' in content.lower() or 'background-only' in content.lower():
        cat = 'foreground_background_confusion'
    elif 'chain-only silent' in content.lower() or 'standalone silent' in content.lower():
        cat = 'silent_dispatch_error'
    elif 'after:' in content.lower() and 'dep' in content.lower():
        cat = 'dependency_error'
    
    error_cats[cat] += 1
    if len(error_examples[cat]) < 3:
        error_examples[cat].append({
            'args': {k: str(v)[:100] for k, v in args.items()},
            'error': content[:300],
            'session': e['call'].get('sessionId', '')[:20],
        })

print(f"\nError categories:")
for cat, count in error_cats.most_common():
    print(f"  {cat}: {count}")

print(f"\nError examples:")
for cat, examples in error_examples.items():
    print(f"\n  [{cat}] ({len(examples)} examples)")
    for ex in examples:
        print(f"    Args: {ex['args']}")
        print(f"    Error: {ex['error'][:200]}")
        print()

# === TODO DEEP DIVE ===
print("=" * 60)
print("TODO FAILURE ANALYSIS")
print("=" * 60)

todo_calls = [c for c in our_calls if c['toolName'] == 'todo']
todo_errors = []
for c in todo_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        todo_errors.append({
            'call': c,
            'result': res,
            'args': c.get('arguments', {}),
        })

print(f"Total todo calls: {len(todo_calls)}")
print(f"Total errors: {len(todo_errors)}")

todo_error_cats = Counter()
todo_error_examples = defaultdict(list)
for e in todo_errors:
    content = e['result'].get('content', '')
    args = e['args']
    
    cat = 'unknown'
    if 'pending' in content.lower() and 'start' in content.lower():
        cat = 'complete_before_start'
    elif 'blocked by' in content.lower():
        cat = 'blocked_dependency'
    elif 'Task id is required' in content:
        cat = 'missing_task_id'
    elif 'already exists' in content.lower() or 'duplicate' in content.lower():
        cat = 'duplicate_task'
    elif 'not found' in content.lower():
        cat = 'task_not_found'
    elif 'invalid' in content.lower() or 'expected' in content.lower():
        cat = 'schema_validation'
    
    todo_error_cats[cat] += 1
    if len(todo_error_examples[cat]) < 3:
        todo_error_examples[cat].append({
            'args': {k: str(v)[:100] for k, v in args.items()},
            'error': content[:300],
            'session': e['call'].get('sessionId', '')[:20],
        })

print(f"\nError categories:")
for cat, count in todo_error_cats.most_common():
    print(f"  {cat}: {count}")

print(f"\nError examples:")
for cat, examples in todo_error_examples.items():
    print(f"\n  [{cat}] ({len(examples)} examples)")
    for ex in examples:
        print(f"    Args: {ex['args']}")
        print(f"    Error: {ex['error'][:200]}")
        print()

# === BG_TASK DEEP DIVE ===
print("=" * 60)
print("BG_TASK FAILURE ANALYSIS")
print("=" * 60)

bg_calls = [c for c in our_calls if c['toolName'] == 'bg_task']
bg_errors = []
for c in bg_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        bg_errors.append({
            'call': c,
            'result': res,
            'args': c.get('arguments', {}),
        })

print(f"Total bg_task calls: {len(bg_calls)}")
print(f"Total errors: {len(bg_errors)}")

bg_error_cats = Counter()
bg_error_examples = defaultdict(list)
for e in bg_errors:
    content = e['result'].get('content', '')
    args = e['args']
    
    cat = 'unknown'
    if 'already running' in content.lower():
        cat = 'duplicate_command'
    elif 'cancelled' in content.lower():
        cat = 'task_cancelled'
    elif 'TOOL CALL LOOP' in content:
        cat = 'tool_call_loop_blocked'
    elif 'Validation failed' in content or 'Invalid arguments' in content:
        cat = 'schema_validation'
        if 'not valid JSON' in content:
            cat = 'malformed_json'
        elif 'expected one of' in content:
            cat = 'invalid_action_value'
    elif 'Unknown task id' in content or 'unknown' in content.lower():
        cat = 'unknown_task_id'
    elif 'timeout' in content.lower():
        cat = 'timeout'
    elif 'not found' in content.lower():
        cat = 'task_not_found'
    
    bg_error_cats[cat] += 1
    if len(bg_error_examples[cat]) < 3:
        bg_error_examples[cat].append({
            'args': {k: str(v)[:100] for k, v in args.items()},
            'error': content[:300],
            'session': e['call'].get('sessionId', '')[:20],
        })

print(f"\nError categories:")
for cat, count in bg_error_cats.most_common():
    print(f"  {cat}: {count}")

print(f"\nError examples:")
for cat, examples in bg_error_examples.items():
    print(f"\n  [{cat}] ({len(examples)} examples)")
    for ex in examples:
        print(f"    Args: {ex['args']}")
        print(f"    Error: {ex['error'][:200]}")
        print()

# === SCHEDULE_WAKEUP ===
print("=" * 60)
print("SCHEDULE_WAKEUP FAILURE ANALYSIS")
print("=" * 60)

sw_calls = [c for c in our_calls if c['toolName'] == 'schedule_wakeup']
sw_errors = []
for c in sw_calls:
    tcid = c['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        sw_errors.append({
            'call': c,
            'result': res,
            'args': c.get('arguments', {}),
        })

print(f"Total schedule_wakeup calls: {len(sw_calls)}")
print(f"Total errors: {len(sw_errors)}")
for e in sw_errors:
    print(f"  Args: {e['args']}")
    print(f"  Error: {e['result'].get('content', '')[:300]}")
