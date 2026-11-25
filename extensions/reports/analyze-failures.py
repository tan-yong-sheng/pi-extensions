#!/usr/bin/env python3
"""Analyze tool call failures for our extension tools."""
import json, re, sys
from collections import defaultdict, Counter

import os
from pathlib import Path
# Where extract-tool-calls.py wrote the raw dumps. Override with AUDIT_RAW_DIR.
RAW_DIR = Path(os.environ.get('AUDIT_RAW_DIR',
                             str(Path.home() / '.pi/agent/cache/audit')))

OUR_TOOLS = {'todo', 'bg_task', 'subagent', 'schedule_wakeup'}

# Load data
with open(str(RAW_DIR / 'tool-calls-raw.json')) as f:
    calls_data = json.load(f)

with open(str(RAW_DIR / 'tool-results-raw.json')) as f:
    results_data = json.load(f)

calls = calls_data['calls']
results = results_data

# Filter to our tools
our_calls = [c for c in calls if c['toolName'] in OUR_TOOLS]
print(f"Our tool calls: {len(our_calls)}")

# Per-tool stats
per_tool = defaultdict(lambda: {'calls': 0, 'errors': 0, 'sessions': set(), 'error_types': Counter(), 'arg_patterns': Counter()})

for call in our_calls:
    name = call['toolName']
    tcid = call['toolCallId']
    res = results.get(tcid, {})
    is_error = res.get('isError', False)
    session = call.get('sessionId', '')
    
    per_tool[name]['calls'] += 1
    per_tool[name]['sessions'].add(session)
    
    if is_error:
        per_tool[name]['errors'] += 1
        # Classify error type
        content = res.get('content', '')
        error_type = 'unknown'
        if 'invalid' in content.lower() or 'missing' in content.lower() or 'required' in content.lower():
            error_type = 'bad_params'
        elif 'not found' in content.lower() or 'does not exist' in content.lower():
            error_type = 'not_found'
        elif 'permission' in content.lower() or 'denied' in content.lower():
            error_type = 'permission'
        elif 'timeout' in content.lower():
            error_type = 'timeout'
        elif 'already' in content.lower() or 'duplicate' in content.lower():
            error_type = 'duplicate'
        per_tool[name]['error_types'][error_type] += 1
    
    # Track argument patterns (action values, etc.)
    args = call.get('arguments', {})
    if isinstance(args, dict):
        # For tools with 'action' param
        if 'action' in args:
            per_tool[name]['arg_patterns'][f"action={args['action']}"] += 1
        # For todo: track action
        if name == 'todo' and 'action' in args:
            per_tool[name]['arg_patterns'][f"todo_action={args['action']}"] += 1
        # For bg_task: track action
        if name == 'bg_task' and 'action' in args:
            per_tool[name]['arg_patterns'][f"bg_task_action={args['action']}"] += 1
        # For subagent: track agent name
        if name == 'subagent' and 'agent' in args:
            per_tool[name]['arg_patterns'][f"agent={args['agent']}"] += 1

# Print summary
print("\n=== PER-TOOL SUMMARY ===")
for name, stats in sorted(per_tool.items()):
    err_rate = stats['errors'] / stats['calls'] * 100 if stats['calls'] > 0 else 0
    print(f"\n{name}:")
    print(f"  Calls: {stats['calls']}")
    print(f"  Sessions: {len(stats['sessions'])}")
    print(f"  Errors: {stats['errors']} ({err_rate:.1f}%)")
    print(f"  Error types: {dict(stats['error_types'])}")
    print(f"  Top arg patterns: {stats['arg_patterns'].most_common(10)}")

# Find repeated calls (same tool + similar args in same session)
print("\n=== REPEATED CALL PATTERNS ===")
session_calls = defaultdict(list)
for call in our_calls:
    session = call.get('sessionId', '')
    session_calls[session].append(call)

repeat_count = 0
for session, scalls in session_calls.items():
    # Group by tool name
    tool_groups = defaultdict(list)
    for c in scalls:
        tool_groups[c['toolName']].append(c)
    
    for tool_name, tcalls in tool_groups.items():
        if len(tcalls) >= 3:
            # Check if args are similar
            arg_strs = [json.dumps(c.get('arguments', {}), sort_keys=True) for c in tcalls]
            unique_args = set(arg_strs)
            if len(unique_args) < len(arg_strs) * 0.5:  # More than half are duplicates
                repeat_count += 1
                print(f"  Session {session[:20]}...: {tool_name} called {len(tcalls)}x, {len(unique_args)} unique arg sets")

print(f"\nSessions with repeated patterns: {repeat_count}")

# Find error sequences (consecutive errors on same tool)
print("\n=== ERROR SEQUENCES ===")
error_sequences = []
for session, scalls in session_calls.items():
    # Sort by timestamp
    scalls.sort(key=lambda x: x.get('timestamp', ''))
    
    consecutive_errors = 0
    current_tool = None
    for call in scalls:
        tcid = call['toolCallId']
        res = results.get(tcid, {})
        is_error = res.get('isError', False)
        
        if is_error and call['toolName'] in OUR_TOOLS:
            if call['toolName'] == current_tool:
                consecutive_errors += 1
            else:
                if consecutive_errors >= 2:
                    error_sequences.append({
                        'session': session,
                        'tool': current_tool,
                        'count': consecutive_errors,
                    })
                current_tool = call['toolName']
                consecutive_errors = 1
        else:
            if consecutive_errors >= 2:
                error_sequences.append({
                    'session': session,
                    'tool': current_tool,
                    'count': consecutive_errors,
                })
            consecutive_errors = 0
            current_tool = None
    # Flush a trailing run: errors at the end of a session were dropped.
    if consecutive_errors >= 2:
        error_sequences.append({
            'session': session,
            'tool': current_tool,
            'count': consecutive_errors,
        })

error_sequences.sort(key=lambda s: -s['count'])
print(f"Error sequences (2+ consecutive): {len(error_sequences)}")
for seq in error_sequences[:20]:
    print(f"  {seq['tool']}: {seq['count']}x in session {seq['session'][:20]}...")

# Sample error messages
print("\n=== SAMPLE ERROR MESSAGES ===")
error_samples = defaultdict(list)
for call in our_calls:
    tcid = call['toolCallId']
    res = results.get(tcid, {})
    if res.get('isError', False):
        name = call['toolName']
        content = res.get('content', '')[:300]
        if len(error_samples[name]) < 5:
            error_samples[name].append(content)

for name, samples in error_samples.items():
    print(f"\n{name}:")
    for s in samples:
        print(f"  {s[:200]}")
