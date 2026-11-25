#!/usr/bin/env python3
"""The documented gap: `git add x && git commit` in ONE command bypasses the
staged-index gate, because the handler fires before the add runs.

Find real occurrences: a bash tool call that stages a file and commits in the
same command, where the file is over the 5000-token limit.
"""
import json, os, re, glob
from collections import Counter

SESSIONS = '/home/tys203831/.pi/agent/sessions'
ADD = re.compile(r'git\s+add\s+(?:[^\s;&|]+\s+)*([\w./-]+)')
COMMIT = re.compile(r'git\s+commit\b')

candidates = []

def handle(path, line):
    try:
        o = json.loads(line)
    except Exception:
        return
    m = o.get('message', {})
    if not isinstance(m, dict) or m.get('role') != 'assistant':
        return
    for c in m.get('content', []):
        if not isinstance(c, dict) or c.get('type') != 'toolCall':
            continue
        if c.get('name') != 'bash':
            continue
        cmd = str((c.get('arguments', {}) or {}).get('command', ''))
        if not (ADD.search(cmd) and COMMIT.search(cmd)):
            continue
        candidates.append({'session_file': path, 'cmd': cmd})

for path in glob.glob(os.path.join(SESSIONS, '*', '*.jsonl')):
    try:
        with open(path) as f:
            for line in f:
                if '"toolCall"' not in line or 'git' not in line:
                    continue
                handle(path, line)
    except Exception:
        continue

print(f"bash calls that add AND commit in one command: {len(candidates)}")
seen = {}
for c in candidates:
    for f in ADD.findall(c['cmd']):
        f = f.strip('"\'').strip()
        if not f or f.startswith('-') or '*' in f:
            continue
        seen.setdefault(f, c['cmd'])

print(f"unique staged paths in same-command add+commit: {len(seen)}\n")
for f, cmd in sorted(seen.items()):
    full = None
    for base in ['/home/tys203831/.pi/agent',
                 '/home/tys203831/.pi/agent/extensions']:
        p = os.path.join(base, f)
        if os.path.exists(p):
            full = p
            break
    if full:
        tok = os.path.getsize(full) // 4
        flag = 'OVER LIMIT' if tok > 5000 else 'ok'
        print(f"  {tok:6d} tok  {flag:11s} {f}")
    else:
        print(f"  (not on disk)  {f}")

print("\nlongest 5 example commands:")
for c in sorted(candidates, key=lambda x: -len(x['cmd']))[:5]:
    print(f"  {c['cmd'][:200]}")
