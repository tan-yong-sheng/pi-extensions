#!/usr/bin/env python3
"""Extract tool call data from pi sessions for extension tool analysis."""
import os, json, datetime, sys, re
from collections import defaultdict

import os
from pathlib import Path

HOME = Path.home()
# Where extract-tool-calls.py writes the raw dumps. Override with AUDIT_RAW_DIR.
RAW_DIR = Path(os.environ.get('AUDIT_RAW_DIR',
                             str(HOME / '.pi/agent/cache/audit')))
RAW_DIR.mkdir(parents=True, exist_ok=True)

# Override with AUDIT_SESSIONS_DIR; defaults to this machine's pi sessions.
SESSIONS_DIR = os.environ.get('AUDIT_SESSIONS_DIR',
                              str(HOME / '.pi/agent/sessions'))
CUTOFF = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=90)

# Our extension tools
OUR_TOOLS = {'todo', 'bg_task', 'subagent', 'schedule_wakeup'}

# Also track all tools for context
ALL_TOOLS = set()

def parse_session_date(filename):
    """Parse date from session filename."""
    try:
        # Format: 2026-11-25T08-50-04-625Z_01a211e5-...
        date_part = filename[:24]  # 2026-11-25T08-50-04-625Z
        dt = datetime.datetime.strptime(date_part, '%Y-%m-%dT%H-%M-%S-%fZ')
        return dt.replace(tzinfo=datetime.timezone.utc)
    except:
        return None

def extract_tool_calls(path):
    """Extract tool calls and results from a session file."""
    calls = []  # list of {toolName, arguments, toolCallId, timestamp, sessionId}
    results = {}  # toolCallId -> {isError, content, durationMs, timestamp}
    session_id = None
    
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except:
                    continue
                
                if d.get('type') == 'session':
                    session_id = d.get('id', '')
                
                if d.get('type') != 'message':
                    continue
                
                msg = d.get('message', {})
                role = msg.get('role', '')
                
                if role == 'assistant':
                    content = msg.get('content', [])
                    if isinstance(content, list):
                        for c in content:
                            if isinstance(c, dict) and c.get('type') == 'toolCall':
                                name = c.get('name', '')
                                args = c.get('arguments', {})
                                tcid = c.get('id', '')
                                ts = msg.get('timestamp', '')
                                calls.append({
                                    'toolName': name,
                                    'arguments': args,
                                    'toolCallId': tcid,
                                    'timestamp': ts,
                                    'sessionId': session_id,
                                    'sessionPath': path,
                                })
                                ALL_TOOLS.add(name)
                
                elif role == 'toolResult':
                    tcid = msg.get('toolCallId', '')
                    is_error = msg.get('isError', False)
                    content = msg.get('content', [])
                    duration = msg.get('durationMs', 0)
                    ts = msg.get('timestamp', '')
                    tool_name = msg.get('toolName', '')
                    
                    # Extract text content
                    text_parts = []
                    if isinstance(content, list):
                        for c in content:
                            if isinstance(c, dict) and c.get('type') == 'text':
                                text_parts.append(c.get('text', ''))
                            elif isinstance(c, dict) and c.get('type') == 'image':
                                text_parts.append('[IMAGE]')
                    elif isinstance(content, str):
                        text_parts.append(content)
                    
                    results[tcid] = {
                        'isError': is_error,
                        'content': '\n'.join(text_parts)[:2000],  # truncate
                        'fullContent': '\n'.join(text_parts),
                        'durationMs': duration,
                        'timestamp': ts,
                        'toolName': tool_name,
                    }
    except Exception as e:
        # Re-raise so main() counts this file in its failed list. Returning the
        # partial calls/results here would make an incomplete scan look like a
        # complete one (Greptile review on PR #170).
        raise RuntimeError(f"{path}: {e}") from e

    return calls, results

def main():
    all_calls = []
    all_results = {}
    session_count = 0
    
    failed = []
    for root, dirs, files in os.walk(SESSIONS_DIR):
        for f in files:
            if not f.endswith('.jsonl'):
                continue
            path = os.path.join(root, f)
            dt = parse_session_date(f)
            if dt is None:
                try:
                    dt = datetime.datetime.fromtimestamp(os.path.getmtime(path), tz=datetime.timezone.utc)
                except:
                    continue
            if dt < CUTOFF:
                continue
            session_count += 1
            try:
                calls, results = extract_tool_calls(path)
            except Exception as e:
                failed.append((path, str(e)))
                continue
            all_calls.extend(calls)
            all_results.update(results)

    print(f"Sessions scanned: {session_count}", file=sys.stderr)
    print(f"Sessions failed to parse: {len(failed)}", file=sys.stderr)
    for p, e in failed[:10]:
        print(f"  {p}: {e}", file=sys.stderr)
    if len(failed) > 10:
        print(f"  ... and {len(failed)-10} more", file=sys.stderr)
    print(f"Total tool calls: {len(all_calls)}", file=sys.stderr)
    print(f"Total results: {len(all_results)}", file=sys.stderr)
    print(f"All tools seen: {sorted(ALL_TOOLS)}", file=sys.stderr)
    
    # Save raw data for further analysis
    output = {
        'sessions': session_count,
        'total_calls': len(all_calls),
        'calls': all_calls,
        'results': {k: {kk: vv for kk, vv in v.items() if kk != 'fullContent'} for k, v in all_results.items()},
    }
    
    # Also save full results separately (may be large)
    with open(str(RAW_DIR / 'tool-calls-raw.json'), 'w') as f:
        json.dump(output, f)
    
    with open(str(RAW_DIR / 'tool-results-raw.json'), 'w') as f:
        # Save full content for our tools only
        our_results = {}
        for tcid, res in all_results.items():
            if res.get('toolName') in OUR_TOOLS:
                our_results[tcid] = res
        json.dump(our_results, f)
    
    print(f"Data saved to {RAW_DIR}/", file=sys.stderr)

if __name__ == '__main__':
    main()
