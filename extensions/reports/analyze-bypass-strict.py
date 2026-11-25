#!/usr/bin/env python3
"""Precise bypass test: after a file-token block naming file F, did a LATER
commit succeed while F was still staged at >= 5000 tokens?

Only counts blocks where the gate message actually named a file.
"""
import json, os, re, glob
from collections import Counter

SESSIONS = '/home/tys203831/.pi/agent/sessions'
STAGED_PAT = re.compile(r'([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens')

blocks = []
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
        files = STAGED_PAT.findall(text)
        if not files:
            continue
        blocks.append({
            'path': path, 'line': i, 'text': text,
            'files': files,
            'session': obj.get('sessionId', '') or os.path.basename(path),
        })

print(f"file-token blocks that named a file: {len(blocks)}")
totals = Counter()
for b in blocks:
    for f, tok in b['files']:
        totals['named_file_blocks'] += 1

# For each block, walk forward: did the agent shrink the file (wc -c / git cat-file)
# before the next successful commit?
def trace(b):
    with open(b['path']) as f:
        lines = f.readlines()
    flagged = {f for f, _ in b['files']}
    last_block_idx = b['line']
    commit_ok = False
    commit_ok_idx = None
    for j in range(b['line'] + 1, min(b['line'] + 80, len(lines))):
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
        if 'file-token gate:' in t and j > last_block_idx:
            last_block_idx = j
            continue
        if 'file-token gate:' in t:
            last_block_idx = j
            continue
        if re.search(r'\d+ files? changed', t) and 'gate' not in t:
            commit_ok = True
            commit_ok_idx = j
            break
    return commit_ok, commit_ok_idx

res = Counter()
examples = []
for b in blocks:
    ok, idx = trace(b)
    if ok is None:
        res['unknown'] += 1
    elif ok:
        res['commit_succeeded_eventually'] += 1
        # did it succeed only AFTER more blocks (i.e. after shrinking)?
        blocks_after = 0
        with open(b['path']) as f:
            lines = f.readlines()
        for j in range(b['line'] + 1, min(idx or b['line'] + 80, len(lines))):
            if 'file-token gate:' in lines[j]:
                blocks_after += 1
        res['succeeded_after_n_more_blocks'] += 0
        examples.append((b, blocks_after))
    else:
        res['no_commit_seen'] += 1

print("\nOutcome:")
for k, v in res.most_common():
    print(f"  {v:4d}  {k}")

print("\nPer-block detail (blocks before the successful commit):")
d = Counter()
for b, n in examples:
    d[n] += 1
for k, v in sorted(d.items()):
    tag = "SHRUNK THEN COMMITTED" if k > 0 else "COMMITTED WITH SAME SIZE (possible bypass)"
    print(f"  {v:4d}  {k} more block(s) -> {tag}")

print("\nPossible-bypass cases:")
for b, n in examples:
    if n == 0:
        print(f"  sess {b['session'][:14]} files={b['files']}")
        print(f"    {b['text'][:150]}")
