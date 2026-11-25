#!/usr/bin/env python3
"""Two questions the other scripts do not answer.

1. Retry loops: how often was the same (session, file) blocked two or more
   times? That is wasted work even when the agent eventually complies.
2. What happened right after a block: another git attempt, a different tool, or
   nothing? A later successful commit is reported as "commit succeeded", NOT as
   a bypass - whether the oversized file was still oversized at that commit is
   not checked here (see the report's limitations).
"""
import pathlib
import re
import sys
from collections import Counter

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gate_common import normalize_args, block_kind, is_intercepted_git_call, iter_messages, \
    iter_sessions, result_text, session_name

STAGED_PAT = re.compile(r"([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens")
COMMIT_OK_PAT = re.compile(r"\d+ files? changed")
GIT_AGAIN = re.compile(r"\bgit\s+(add|commit|push)\b")
WINDOW = 30

events = []
for path in iter_sessions():
    # Only sessions that mention a gate can contain a block.
    if "gate:" not in path.read_text(errors="replace"):
        continue
    calls = {}
    for number, record, message in iter_messages(path):
        role = message.get("role")
        if role == "assistant":
            for part in message.get("content", []):
                if isinstance(part, dict) and part.get("type") == "toolCall":
                    calls[part.get("id")] = (part.get("name", ""), normalize_args(part.get("arguments")))
            continue
        if role != "toolResult" or message.get("toolName") != "bash":
            continue
        if not is_intercepted_git_call(calls, message):
            continue
        kind = block_kind(result_text(message))
        if kind != "file_token":
            continue
        files = [f for f, _ in STAGED_PAT.findall(result_text(message))]
        events.append({
            "path": str(path), "line": number, "files": files,
            "session": session_name(record, path),
        })

print(f"file-token gate blocks: {len(events)}")

per_key = Counter((e["session"], f) for e in events for f in e["files"])
loops = {k: v for k, v in per_key.items() if v >= 2}
print(f"\n(session, file) pairs blocked 2+ times: {len(loops)}")
print(f"  redundant repeat blocks: {sum(v - 1 for v in loops.values())} of {len(events)}")
for (session, name), count in sorted(loops.items(), key=lambda x: -x[1])[:10]:
    print(f"  {count}x  {name}  sess {session[:19]}")

print("\nfirst tool call after a block:")
outcomes = Counter()
for event in events:
    lines = open(event["path"], errors="replace").read().splitlines()
    outcome = "no_followup"
    for j in range(event["line"] + 1, min(event["line"] + 1 + WINDOW, len(lines))):
        try:
            record = __import__("json").loads(lines[j])
        except Exception:
            continue
        message = record.get("message", {})
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        for part in message.get("content", []):
            if not isinstance(part, dict) or part.get("type") != "toolCall":
                continue
            name = part.get("name", "")
            if name == "bash":
                command = str(normalize_args(part.get("arguments")).get("command", ""))
                outcome = "git_retry" if GIT_AGAIN.search(command) else "bash_other"
            elif name in ("edit", "write", "multiedit"):
                outcome = "file_edit"
            else:
                outcome = f"tool:{name}"
            break
        if outcome != "no_followup":
            break
    outcomes[outcome] += 1

for outcome, count in outcomes.most_common():
    print(f"  {count:4d}  {outcome}")
