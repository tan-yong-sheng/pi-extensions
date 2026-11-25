#!/usr/bin/env python3
"""Find sessions where git-repo-gates file-size limit fired and how agents responded."""
import json, re, sys
from collections import defaultdict

# Search all session files for gate-related content
import os, glob

sessions_dir = '/home/tys203831/.pi/agent/sessions'
pattern = re.compile(r'(file-size gate|5000 tokens|repo-gates|git-repo-gates|pr-size gate|divergence gate)', re.I)

hits = []
for path in glob.glob(os.path.join(sessions_dir, '*', '*.jsonl')):
    try:
        with open(path) as f:
            for i, line in enumerate(f):
                if pattern.search(line):
                    # Extract session id from filename
                    session_id = os.path.basename(path).replace('.jsonl', '')
                    hits.append({
                        'file': path,
                        'session': session_id,
                        'line_num': i,
                        'line': line[:500],
                    })
    except:
        pass

print(f"Total hits: {len(hits)}")

# Categorize hits
gate_types = defaultdict(int)
for h in hits:
    line = h['line']
    if 'file-size gate' in line.lower():
        gate_types['file_size_gate'] += 1
    elif 'pr-size gate' in line.lower():
        gate_types['pr_size_gate'] += 1
    elif 'divergence gate' in line.lower():
        gate_types['divergence_gate'] += 1
    elif 'repo-gates' in line.lower() or 'git-repo-gates' in line.lower():
        gate_types['repo_gates_generic'] += 1
    else:
        gate_types['other'] += 1

print(f"Gate types: {dict(gate_types)}")

# Show unique sessions
unique_sessions = set(h['session'] for h in hits)
print(f"Unique sessions: {len(unique_sessions)}")

# Show sample hits for file-size gate
print("\n=== FILE-SIZE GATE HITS ===")
file_size_hits = [h for h in hits if 'file-size gate' in h['line'].lower()]
print(f"File-size gate hits: {len(file_size_hits)}")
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
