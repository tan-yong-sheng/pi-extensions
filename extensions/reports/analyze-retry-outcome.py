#!/usr/bin/env python3
"""Did the agent loop on the same blocked file, and did any retry SUCCEED?

A successful commit of the same oversized file after a block would be a real
bypass. Repeated blocks on the same file = a wasteful retry loop.
"""
import json, os, re, glob
from collections import Counter, defaultdict

SESSIONS = '/home/tys203831/.pi/agent/sessions'
STAGED_PAT = re.compile(r'([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens')

events = []
for path in glob.glob(os.path.join(SESSIONS, '*', '*.jsonl')):
    try:
        with open(path) as f:
            lines = f.readlines()
    except Exception:
        continue
    for i, line in enumerate(lines):
        if 'file-token gate:' not in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        msg = obj.get('message', {})
        if not isinstance(msg, dict) or msg.get('role') != 'toolResult':
            continue
        content = msg.get('content', [])
        text = ''
        if isinstance(content, list):
            for c in content:
                if isinstance(c, dict):
                    text += str(c.get('text', ''))
        elif isinstance(content, str):
            text = content
        if not re.search(r'file-token gate:', text):
            continue
        files = STAGED_PAT.findall(text)
        events.append({
            'path': path, 'line': i, 'text': text,
            'files': [f for f, _ in files],
            'session': obj.get('sessionId', '') or os.path.basename(path),
            'isError': msg.get('isError', False),
        })

print(f"file-token gate blocks: {len(events)}")

# 1. Repeat blocks on the same file in the same session = retry loop
per_key = Counter((e['session'], f) for e in events for f in e['files'])
loops = {k: v for k, v in per_key.items() if v >= 2}
print(f"\n(session, file) pairs blocked 2+ times: {len(loops)}")
for (s, f), v in sorted(loops.items(), key=lambda x: -x[1])[:12]:
    print(f"  {v}x  {f}   sess {s[:14]}")

total_loop_blocks = sum(v - 1 for v in loops.values())
print(f"Redundant blocks (repeat attempts): {total_loop_blocks} of {len(events)}")

# 2. Did a later COMMIT of the same file succeed?
# Look for a bash 'git commit' toolResult AFTER the block with no gate error.
def commit_outcomes(ev):
    with open(ev['path']) as f:
        lines = f.readlines()
    flagged = set(ev['files'])
    results = []
    for j in range(ev['line'] + 1, min(ev['line'] + 60, len(lines))):
        try:
            o = json.loads(lines[j])
        except Exception:
            continue
        m = o.get('message', {})
        if not isinstance(m, dict) or m.get('role') != 'toolResult':
            continue
        c2 = m.get('content', [])
        t = ''
        if isinstance(c2, list):
            for c in c2:
                if isinstance(c, dict):
                    t += str(c.get('text', ''))
        elif isinstance(c2, str):
            t = c2
        if re.search(r'\d+ files? changed|\[main \w+\]|\[.*\] .* commit', t) and 'gate' not in t:
            results.append(('commit_ok', t[:120]))
            break
        if 'file-token gate:' in t:
            results.append(('commit_blocked_again', t[:120]))
            break
    return results

outcomes = Counter()
bypass_examples = []
for ev in events:
    r = commit_outcomes(ev)
    if not r:
        outcomes['no_followup_commit_seen'] += 1
        continue
    kind, txt = r[0]
    outcomes[kind] += 1
    if kind == 'commit_ok':
        bypass_examples.append({'session': ev['session'][:14], 'files': ev['files'], 'text': txt})

print("\nOutcome of the next commit attempt after a file-token block:")
for k, c in outcomes.most_common():
    print(f"  {c:4d}  {k}")

print(f"\nBYPASS candidates (commit succeeded after a gate block on that file): {len(bypass_examples)}")
for b in bypass_examples:
    print(f"  sess {b['session']} files={b['files']}")
    print(f"    {b['text'][:110]}")
