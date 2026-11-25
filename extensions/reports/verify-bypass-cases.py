#!/usr/bin/env python3
"""Ground truth: for the 'committed with same size' cases, did the commit
actually contain the oversized file, and is the file still oversized at HEAD?

This distinguishes a real bypass (oversized file landed in a commit) from a
false positive (the commit was of other files; the flagged file was unstaged
or already committed at HEAD).
"""
import json, os, re, glob, subprocess

SESSIONS = '/home/tys203831/.pi/agent/sessions'
REPO = '/home/tys203831/.pi/agent'

def commits_in_session(path, start, end):
    """Return (commit_cmd, files_listed) for each successful commit result."""
    with open(path) as f:
        lines = f.readlines()
    out = []
    for j in range(start, min(end, len(lines))):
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
        if re.search(r'\d+ files? changed', t) and 'gate' not in t:
            # capture the file list block
            files = re.findall(r'^\s*([\w./-]+\.\w+)\s*\|\s*\d+', t, re.M)
            out.append((j, files, t[:300]))
    return out

CASES = [
    ('2026-11-24', 'remote-agent-bootstrap/deploy.sh', 13424),
    ('2026-11-21', 'remote-agent-bootstrap/scripts/verify-fleet.sh', 5347),
    ('2026-11-21', 'remote-agent-bootstrap/lib/t3.sh', 5049),
    ('2026-11-23', 'extensions/scheduler.ts', 5682),
]

for day, target, tok in CASES:
    print("=" * 70)
    print(f"{target} ({tok} tokens) in sessions from {day}")
    found = glob.glob(os.path.join(SESSIONS, '*', f'{day}T*.jsonl'))
    hits = 0
    for path in found:
        try:
            with open(path) as f:
                lines = f.readlines()
        except Exception:
            continue
        for i, line in enumerate(lines):
            if target not in line or 'file-token gate:' not in line:
                continue
            try:
                o = json.loads(line)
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
            if target not in t:
                continue
            hits += 1
            print(f"\n-- block at {os.path.basename(path)[:30]} line {i}")
            for j, files, preview in commits_in_session(path, i + 1, i + 80):
                print(f"   later commit at line {j}: files listed = {files[:12]}")
                print(f"      {preview[:160]}")
            if hits >= 2:
                break
        if hits >= 2:
            break

print("\n" + "=" * 70)
print("CURRENT SIZE OF THESE FILES ON DISK (bytes/4 = tokens)")
for _, target, _ in CASES:
    p = os.path.join(REPO, target)
    if os.path.exists(p):
        b = os.path.getsize(p)
        print(f"  {target}: {b} bytes = {b//4} tokens  {'OVER LIMIT' if b//4 > 5000 else 'ok'}")
    else:
        print(f"  {target}: not present at {REPO}")
