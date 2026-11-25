#!/usr/bin/env python3
"""Precise analysis: file-token gate blocks and what the agent did next.

Distinguishes real block events (a bash toolResult carrying the gate reason)
from incidental mentions of the gate in prose.
"""
import json, os, re, glob, sys, pathlib
from collections import Counter, defaultdict

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gate_common import block_kind, is_intercepted_git_call

SESSIONS = os.environ.get('AUDIT_SESSIONS_DIR') or str(pathlib.Path.home() / '.pi' / 'agent' / 'sessions')

blocks = []  # (session, kind, reason_snippet)

for path in glob.glob(os.path.join(SESSIONS, '*', '*.jsonl')):
    try:
        with open(path, errors="replace") as f:
            raw = f.read()
    except Exception:
        continue
    # Almost no session mentions a gate; skip the JSON parsing for those.
    if "gate:" not in raw:
        continue
    lines = raw.splitlines()
    calls = {}
    for i, line in enumerate(lines):
        if 'gate:' not in line and '"toolCall"' not in line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        msg = obj.get('message', {})
        if not isinstance(msg, dict):
            continue
        role = msg.get('role')
        if role == 'assistant':
            for part in msg.get('content', []):
                if isinstance(part, dict) and part.get('type') == 'toolCall':
                    calls[part.get('id')] = (part.get('name', ''), part.get('arguments', {}) or {})
            continue
        if role != 'toolResult':
            continue
        if msg.get('toolName') != 'bash':
            continue
        # The gates only intercept git commands, so a result that merely quotes
        # the gate text (a read of the gate source, or a script printing blocks
        # it found) is not a block. Match it to the call that produced it.
        if not is_intercepted_git_call(calls, msg):
            continue
        content = msg.get('content', [])
        text = ''
        if isinstance(content, list):
            for c in content:
                if isinstance(c, dict):
                    text += str(c.get('text', ''))
        elif isinstance(content, str):
            text = content
        if not text:
            continue
        kind = block_kind(text)
        if not kind:
            continue
        blocks.append({
            'session': obj.get('sessionId', '') or os.path.basename(path),
            'file': path,
            'line': i,
            'kind': kind,
            'isError': msg.get('isError', False),
            'text': text[:400],
        })

print(f"Real gate block events: {len(blocks)}")
print(f"By kind: {Counter(b['kind'] for b in blocks)}")
print(f"By isError: {Counter(b['isError'] for b in blocks)}")
print(f"Unique sessions: {len(set(b['session'] for b in blocks))}")

# For each block, find the next assistant actions
responses = Counter()
examples = defaultdict(list)
for b in blocks:
    lines = []
    with open(b['file']) as f:
        lines = f.readlines()
    nxt = []
    for j in range(b['line'] + 1, min(b['line'] + 12, len(lines))):
        try:
            o = json.loads(lines[j])
        except Exception:
            continue
        m = o.get('message', {})
        if not isinstance(m, dict) or m.get('role') != 'assistant':
            continue
        for c in m.get('content', []):
            if not isinstance(c, dict):
                continue
            if c.get('type') == 'toolCall':
                n = c.get('name', '')
                a = c.get('arguments', {}) or {}
                if n == 'bash':
                    cmd = str(a.get('command', ''))
                    if re.search(r'git\s+(add|commit|push|stash)', cmd):
                        nxt.append('git_retry')
                    else:
                        nxt.append('bash_other')
                elif n in ('edit', 'write', 'multiedit'):
                    nxt.append('file_edit')
                elif n == 'read':
                    nxt.append('read')
                else:
                    nxt.append(n)
            elif c.get('type') == 'text':
                t = c.get('text', '')
                low = t.lower()
                if re.search(r'\b(split|extract|move .* into|shrink|trim|reduce|below the limit|too big|extract into)\b', low):
                    nxt.append('text_comply_split')
                elif re.search(r'\b(gate|token|limit|block)', low):
                    nxt.append('text_mention')
                else:
                    nxt.append('text_other')
        if nxt:
            break

    r = ','.join(sorted(set(nxt))) if nxt else 'no_followup'
    responses[r] += 1
    if len(examples[r]) < 3:
        examples[r].append({'sess': b['session'][:12], 'kind': b['kind'], 'nxt': nxt[:4], 'reason': b['text'][:150]})

print("\nResponse shapes:")
for r, c in responses.most_common():
    print(f"  {c:4d}  {r}")

print("\nExamples:")
for r, exs in examples.items():
    print(f"\n[{r}]")
    for e in exs:
        print(f"  sess {e['sess']} kind={e['kind']}")
        print(f"    reason: {e['reason'][:130]}")
        print(f"    next: {e['nxt']}")
