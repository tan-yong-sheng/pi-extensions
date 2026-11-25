#!/usr/bin/env python3
"""Find sessions where git-repo-gates file-size limit fired and how agents responded."""
import json, re, sys
from collections import defaultdict

# Search all session files for gate-related content
import os, glob
from pathlib import Path

sessions_dir = os.environ.get('AUDIT_SESSIONS_DIR',
                              str(Path.home() / '.pi/agent/sessions'))
# Real gate strings from extensions/git-repo-gates.ts.
pattern = re.compile(r'(file-token gate|5000-token|pr-size gate|divergence gate|file_token)', re.I)

hits = []
for path in glob.glob(os.path.join(sessions_dir, '*', '*.jsonl')):
    try:
        with open(path) as f:
            for i, line in enumerate(f):
                if pattern.search(line):
                    # Extract session id from filename
                    session_id = os.path.basename(path).replace('.jsonl', '')
                    m = pattern.search(line)
                    # Keep a window around the match so the context survives.
                    if m:
                        s = max(0, m.start() - 500)
                        snippet = line[s:m.end() + 1000]
                    else:
                        snippet = line[:1500]
                    hits.append({
                        'file': path,
                        'session': session_id,
                        'line_num': i + 1,
                        'line': snippet,
                    })
    except:
        pass

print(f"Total hits: {len(hits)}")

# Categorize hits
gate_types = defaultdict(int)
for h in hits:
    line = h['line'].lower()
    if 'file-token gate' in line or 'file_token' in line or '5000-token' in line:
        gate_types['file_token_gate'] += 1
    elif 'pr-size gate' in line:
        gate_types['pr_size_gate'] += 1
    elif 'divergence gate' in line:
        gate_types['divergence_gate'] += 1
    else:
        gate_types['other'] += 1

print(f"Gate types: {dict(gate_types)}")

# Show unique sessions
unique_sessions = set(h['session'] for h in hits)
print(f"Unique sessions: {len(unique_sessions)}")

# Show sample hits for file-token gate
print("\n=== FILE-TOKEN GATE HITS ===")
file_size_hits = [h for h in hits
                  if 'file-token gate' in h['line'].lower()
                  or 'file_token' in h['line'].lower()
                  or '5000-token' in h['line'].lower()]
print(f"File-token gate hits: {len(file_size_hits)}")
for h in file_size_hits[:20]:
    print(f"  Session {h['session'][:20]}... line {h['line_num']}")
    print(f"    {h['line'][:300]}")
    print()

# Show sample hits for pr-size gate
print("\n=== PR-SIZE GATE HITS ===")
pr_size_hits = [h for h in hits if 'pr-size gate' in h['line'].lower()]
print(f"PR-size gate hits: {len(pr_size_hits)}")
for h in pr_size_hits[:20]:
    print(f"  Session {h['session'][:20]}... line {h['line_num']}")
    print(f"    {h['line'][:300]}")
    print()

# Show sample hits for divergence gate
print("\n=== DIVERGENCE GATE HITS ===")
div_hits = [h for h in hits if 'divergence gate' in h['line'].lower()]
print(f"Divergence gate hits: {len(div_hits)}")
for h in div_hits[:20]:
    print(f"  Session {h['session'][:20]}... line {h['line_num']}")
    print(f"    {h['line'][:300]}")
    print()
