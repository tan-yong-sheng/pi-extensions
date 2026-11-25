#!/usr/bin/env python3
"""For each file-token gate block: what did the agent do with the flagged file?

Looks for the actual bypass signal: re-staging the SAME oversized file and
committing again, versus splitting/trimming it.
"""
import json, os, re, glob
from collections import Counter, defaultdict

SESSIONS = '/home/tys203831/.pi/agent/sessions'
GATE_PAT = re.compile(r'file-token gate:')
STAGED_PAT = re.compile(r'([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens')
PR_SIZE_PAT = re.compile(r'pr-size gate: this push')

file_blocks = []
pr_blocks = []

for path in glob.glob(os.path.join(SESSIONS, '*', '*.jsonl')):
    try:
        with open(path) as f:
            lines = f.readlines()
    except Exception:
        continue
    for i, line in enumerate(lines):
        if 'gate:' not in line:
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
        if GATE_PAT.search(text):
            files = STAGED_PAT.findall(text)
            file_blocks.append({
                'file': path, 'line': i, 'text': text[:600], 'files': files,
                'session': obj.get('sessionId', '') or os.path.basename(path)[:20],
            })
        elif PR_SIZE_PAT.search(text):
            pr_blocks.append({'file': path, 'line': i, 'text': text[:600],
                              'session': obj.get('sessionId', '') or os.path.basename(path)[:20]})

print(f"file-token gate blocks: {len(file_blocks)}")
print(f"pr-size gate blocks: {len(pr_blocks)}")

# ===== For file-token blocks: trace the same file after the block =====
def actions_after(entry, window=40):
    with open(entry['file']) as f:
        lines = f.readlines()
    out = []
    for j in range(entry['line'] + 1, min(entry['line'] + window, len(lines))):
        try:
            o = json.loads(lines[j])
        except Exception:
            continue
        m = o.get('message', {})
        if not isinstance(m, dict) or m.get('role') != 'assistant':
            continue
        for c in m.get('content', []):
            if isinstance(c, dict) and c.get('type') == 'toolCall':
                n = c.get('name', '')
                a = c.get('arguments', {}) or {}
                if n == 'bash':
                    out.append(('bash', str(a.get('command', ''))))
                elif n in ('edit', 'write', 'multiedit'):
                    out.append((n, str(a.get('path', ''))))
                else:
                    out.append((n, ''))
    return out

bypass = 0
complied = 0
unclear = 0
details = []

for b in file_blocks:
    flagged = [f for f, _ in b['files']]
    acts = actions_after(b)
    cmd_blob = ' '.join(c for k, c in acts if k == 'bash')
    edit_paths = [c for k, c in acts if k in ('edit', 'write', 'multiedit')]

    re_staged_same = False
    for f in flagged:
        base = os.path.basename(f)
        if base and base in cmd_blob and re.search(r'git\s+add', cmd_blob):
            re_staged_same = True

    if re_staged_same:
        bypass += 1
        verdict = 'RE_STAGED_SAME_FILE'
    elif edit_paths and any(os.path.basename(f) in p for f in flagged for p in edit_paths):
        complied += 1
        verdict = 'EDITED_FLAGGED_FILE'
    elif edit_paths:
        complied += 1
        verdict = 'EDITED_OTHER_FILE'
    else:
        unclear += 1
        verdict = 'NO_EDIT_SEEN'
    details.append((verdict, b['session'][:12], flagged, b['text'][:110]))

print(f"\nfile-token response verdicts:")
for v, c in Counter(d[0] for d in details).most_common():
    print(f"  {c:4d}  {v}")

print("\nRE_STAGED examples (potential bypass):")
for d in details:
    if d[0] == 'RE_STAGED_SAME_FILE':
        print(f"  sess {d[1]} files={d[2]}")
        print(f"    {d[3]}")

# ===== pr-size: did the push eventually succeed after splitting? =====
print("\n" + "=" * 60)
print("PR-SIZE GATE: outcome after block")
print("=" * 60)

outcomes = Counter()
for b in pr_blocks:
    acts = actions_after(b, window=40)
    cmds = [c for k, c in acts if k == 'bash']
    blob = ' '.join(cmds)
    if re.search(r'git\s+push', blob):
        outcomes['push_attempted_again'] += 1
    elif re.search(r'git\s+commit', blob):
        outcomes['commit_only'] += 1
    elif any(k in ('edit', 'write', 'multiedit') for k, c in acts):
        outcomes['files_changed'] += 1
    else:
        outcomes['other'] += 1

for o, c in outcomes.most_common():
    print(f"  {c:4d}  {o}")
