#!/usr/bin/env python3
"""Ground truth for the file-token gate, computed from git history.

The gate (extensions/git-repo-gates.ts, introduced 2026-11-20, refined
2026-11-21) blocks a staged file that is:
  - new and over the limit, or
  - CROSSED the limit (was under at HEAD, is over now), or
  - grew past the legacy tolerance while already over (legacy = allowed, warned).

So a commit that lands an oversized file is only a BYPASS when the file was
UNDER the limit in the parent commit (crossed), or was NEW. A file that was
already over at HEAD is the documented ratchet case.

Also scoped to commits made while the gate existed at all.
"""
import subprocess, re
from collections import defaultdict

REPO = '/home/tys203831/.pi/agent'
LIMIT_BYTES = 5000 * 4
GATE_FROM = '2026-11-20'   # fce836d introduced the file-size gate

def git(*args):
    return subprocess.run(['git', '-C', REPO, *args], capture_output=True, text=True).stdout

commits = [l.split()[0] for l in
           git('log', '--all', '--pretty=format:%H').splitlines()]

def tree_sizes(sha):
    out = {}
    for entry in git('ls-tree', '-r', '-l', sha).splitlines():
        m = re.match(r'\d+\s+\w+\s+([0-9a-f]+)\s+(\d+)\t(.*)', entry)
        if m:
            out[m.group(3)] = int(m.group(2))
    return out

crossed = []      # (sha, date, path, tokens, before_tokens)
newfile = []      # (sha, date, path, tokens)
legacy = defaultdict(list)

for sha in commits:
    date = git('show', '-s', '--format=%ad', '--date=short', sha).strip()
    if date < GATE_FROM:
        continue
    parents = git('show', '-s', '--format=%P', sha).split()
    if not parents:
        continue
    cur = tree_sizes(sha)
    par = tree_sizes(parents[0])
    for path in git('diff-tree', '-r', '--no-commit-id', '--name-only', sha).splitlines():
        if not path:
            continue
        size = cur.get(path)
        if size is None or size <= LIMIT_BYTES:
            continue
        before = par.get(path)
        if before is None:
            newfile.append((sha[:9], date, path, size // 4))
        elif before <= LIMIT_BYTES:
            crossed.append((sha[:9], date, path, size // 4, before // 4))
        else:
            legacy[path].append((sha[:9], date, size // 4))

print(f"commits scanned since {GATE_FROM}: "
      f"{len([1 for s in commits if git('show','-s','--format=%ad','--date=short',s).strip() >= GATE_FROM])}")

print(f"\n=== CROSSED the limit in a commit (real bypass) ===")
print(f"count: {len(crossed)}")
for sha, date, path, tok, btok in crossed:
    print(f"  {sha} {date}  {path}  {btok} -> {tok} tokens")

print(f"\n=== NEW oversized file in a commit (real bypass) ===")
print(f"count: {len(newfile)}")
for sha, date, path, tok in newfile[:40]:
    print(f"  {sha} {date}  {path}  {tok} tokens")
if len(newfile) > 40:
    print(f"  ... and {len(newfile)-40} more")

print(f"\n=== LEGACY: already over at HEAD, grew within tolerance (allowed by design) ===")
print(f"paths: {len(legacy)}, total growth events: {sum(len(v) for v in legacy.values())}")
for path, lst in sorted(legacy.items(), key=lambda x: -len(x[1]))[:15]:
    print(f"  {len(lst):3d}x  {lst[-1][2]:6d} tok  {path}")
