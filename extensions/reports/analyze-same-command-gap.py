#!/usr/bin/env python3
"""The documented gap: `git add x && git commit` in ONE command.

The staged-index gate reads the index before the command runs, so a compound
command that stages and commits in the same shell invocation is never checked
against the file-token limit. This script counts how often agents use that
shape, and - the part that matters - how often the compound command staged a
path that the gate had already blocked in the same session.

Path sizes are not read from the working tree: a file's size at the time of the
commit is not recoverable from a transcript, so this script reports patterns,
not sizes.
"""
import pathlib
import re
import sys
from collections import Counter

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gate_common import normalize_args, block_kind, git_add_targets, is_intercepted_git_call, \
    iter_messages, iter_sessions, result_text, session_name

STAGED_PAT = re.compile(r"([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens")
COMMIT = re.compile(r"\bgit\s+commit\b")

blocks = {}          # session -> set of blocked paths
compound = []        # (session, targets, command)

for path in iter_sessions():
    calls = {}
    for _number, record, message in iter_messages(path):
        role = message.get("role")
        if role == "assistant":
            session = None
            for part in message.get("content", []):
                if not isinstance(part, dict) or part.get("type") != "toolCall":
                    continue
                name = part.get("name", "")
                arguments = normalize_args(part.get("arguments"))
                calls[part.get("id")] = (name, arguments)
                if name != "bash":
                    continue
                command = str(arguments.get("command", ""))
                if not COMMIT.search(command):
                    continue
                added = git_add_targets(command)
                stages_all = any(t in (".", "-A", "--all") for t in added)
                targets = [t for t in added
                           if t not in (".", "-A", "--all") and "*" not in t]
                if targets or stages_all:
                    session = session or session_name(record, path)
                    compound.append((session, targets, stages_all, command))
            continue
        if role != "toolResult" or message.get("toolName") != "bash":
            continue
        if not is_intercepted_git_call(calls, message):
            continue
        text = result_text(message)
        if block_kind(text) == "file_token":
            session = session_name(record, path)
            blocks.setdefault(session, set()).update(f for f, _ in STAGED_PAT.findall(text))


def same_path(a, b):
    return a == b or a.endswith("/" + b) or b.endswith("/" + a)


print(f"compound `git add` + `git commit` bash calls: {len(compound)}")
unique = Counter(t for _s, targets, _all, _c in compound for t in targets)
print(f"distinct paths staged that way: {len(unique)}")
print(f"  of those, calls staging everything (`-A` / `.` / `--all`): "
      f"{sum(1 for _s, _t, a, _c in compound if a)}")

hits = []
for session, targets, stages_all, command in compound:
    blocked = blocks.get(session, set())
    if not blocked:
        continue
    matched = (["<stages-everything>"] if stages_all else
               [t for t in targets if any(same_path(t, b) for b in blocked)])
    if matched:
        hits.append((session, matched, command))

print(f"\ncompound calls staging a path the gate had blocked in the same session: {len(hits)}")
for session, matched, command in hits[:10]:
    print(f"  sess {session[:19]}  staged={matched}")
    print(f"    {command[:160]}")
