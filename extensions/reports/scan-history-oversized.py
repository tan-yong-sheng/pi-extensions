#!/usr/bin/env python3
"""Ground truth for the file-token gate, computed from git history.

The gate (extensions/git-repo-gates.ts, introduced 2026-11-20) blocks a staged
file that is new and over the limit, CROSSED the limit (under at HEAD, over
now), or grew more than the legacy tolerance while already over. It skips
lockfiles, snapshots and node_modules, skips binary blobs, and judges a rename
against the blob it came from.

So a commit BYPASSED the gate only when it landed a file the gate would have
blocked. Files already over the limit at HEAD are the documented ratchet and
are counted separately.

Sizes come from the commit's own tree, never from the working copy, so the
numbers describe the commit and not whatever the file looks like today.
"""
import argparse
import pathlib
import subprocess
import sys
from collections import defaultdict

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gate_common import LEGACY_GROWTH_TOLERANCE_BYTES, MAX_BYTES, is_skipped, tokens_for

GATE_FROM = "2026-11-20"   # the file-size gate shipped this day


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True).stdout


def tree_sizes(repo, sha):
    """path -> blob size for every blob in the tree."""
    sizes = {}
    for entry in git(repo, "ls-tree", "-r", "-l", sha).splitlines():
        meta, _, path = entry.partition("\t")
        parts = meta.split()
        if len(parts) == 4 and parts[1] == "blob":
            sizes[path] = int(parts[3])
    return sizes


def binary_paths(repo, sha):
    """Paths the diff marks binary; numstat prints '-' for both columns."""
    out = git(repo, "diff-tree", "-r", "-M", "--no-commit-id", "--numstat", "-z", sha)
    binaries = set()
    for record in out.split("\0"):
        if not record:
            continue
        fields = record.split("\t")
        if len(fields) >= 3 and fields[0] == "-" and fields[1] == "-":
            binaries.add(fields[-1])
    return binaries


def changes(repo, sha):
    """(status, path, origin_path) for each change; renames carry their source."""
    rows = []
    for line in git(repo, "diff-tree", "-r", "-M", "--no-commit-id", "--name-status", sha).splitlines():
        parts = line.split("\t")
        if len(parts) < 2:
            continue
        status = parts[0][:1]
        if status in ("R", "C") and len(parts) >= 3:
            rows.append((status, parts[2], parts[1]))
        else:
            rows.append((status, parts[1], None))
    return rows


def scan(repo, since=GATE_FROM):
    repo = pathlib.Path(repo)
    commits = [line.split()[0] for line in
               git(repo, "log", "--pretty=format:%H").splitlines()]

    crossed, new, grew = [], [], []
    legacy_ok = 0
    skipped_by_gate = defaultdict(int)
    scanned = 0

    for sha in commits:
        date = git(repo, "show", "-s", "--format=%ad", "--date=short", sha).strip()
        if date < since:
            continue
        parents = git(repo, "show", "-s", "--format=%P", sha).split()
        if not parents:
            continue
        scanned += 1
        cur = tree_sizes(repo, sha)
        par = tree_sizes(repo, parents[0])
        binary = binary_paths(repo, sha)
        for status, path, origin in changes(repo, sha):
            if status == "D" or not path:
                continue
            size = cur.get(path)
            if size is None or size <= MAX_BYTES:
                continue
            # The gate ignores lockfiles, snapshots, node_modules and binaries,
            # so they cannot be bypasses either.
            if is_skipped(path):
                skipped_by_gate["lockfile/snapshot/node_modules"] += 1
                continue
            if path in binary:
                skipped_by_gate["binary"] += 1
                continue
            # A rename is judged against the blob it came from, so an allowed
            # move is not mistaken for a new oversized file.
            before = par.get(origin or path)
            tokens = tokens_for(size)
            entry = (sha[:9], date, path, tokens, size,
                     None if before is None else tokens_for(before), size - (before or 0))
            if before is None:
                new.append(entry)
            elif before <= MAX_BYTES:
                crossed.append(entry)
            elif size > before + LEGACY_GROWTH_TOLERANCE_BYTES:
                grew.append(entry)
            else:
                legacy_ok += 1

    return {
        "commits": scanned,
        "crossed": crossed,
        "new": new,
        "grew": grew,
        "legacy_ok": legacy_ok,
        "skipped": dict(skipped_by_gate),
    }


def print_table(title, rows, header):
    print(f"\n{title}: {len(rows)}")
    if not rows:
        return
    print(header)
    for sha, date, path, tokens, size, before, growth in rows:
        before_text = "-" if before is None else str(before)
        print(f"  {sha}  {date}  {path}  {before_text} -> {tokens} tokens  "
              f"({size} bytes, {growth:+d})")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=str(pathlib.Path.home() / ".pi" / "agent"),
                        help="repository to scan")
    parser.add_argument("--since", default=GATE_FROM, help="earliest commit date to scan")
    args = parser.parse_args()

    result = scan(args.repo, args.since)
    print(f"scanned {result['commits']} commits (since {args.since}), repo {args.repo}")
    print(f"gate-skipped paths in the scan: {result['skipped'] or '{}'}")
    print(f"\nRESULT: {len(result['crossed'])} crossings, {len(result['new'])} new oversized "
          f"files, {len(result['grew'])} legacy files that grew past tolerance "
          f"(all bypasses) | {result['legacy_ok']} legacy files within tolerance (allowed)")
    print_table("CROSSED the limit (under at parent, over now)", result["crossed"],
                "  commit    date        path  before -> after (bytes, growth)")
    print_table("NEW file over the limit", result["new"],
                "  commit    date        path  before -> after (bytes, growth)")
    print_table("LEGACY file grew past tolerance", result["grew"],
                "  commit    date        path  before -> after (bytes, growth)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
