#!/usr/bin/env python3
"""For each gate block: what did the agent do next, and did the push land?

The earlier version decided "re-staged the same file" by searching the joined
command text for the file's basename next to the word `git add`, which fires on
`wc -c big.ts` followed by `git add other.ts`. This one reads the actual `git
add` arguments and requires an exact path match, and it only calls a block a
bypass when a commit or push succeeded afterwards.
"""
import pathlib
import re
import sys
from collections import Counter

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from gate_common import normalize_args, block_kind, git_add_targets, is_intercepted_git_call, \
    iter_messages, iter_sessions, result_text, session_name

STAGED_PAT = re.compile(r"([\w./-]+\.\w+)\s+—\s+(\d+)\s+tokens")
COMMIT_OK_PAT = re.compile(r"\d+ files? changed")
WRITE_PAT = re.compile(r"sed\s+-i|truncate|perl\s+-pi|python3?\s|cat\s*<<|>\s*[\w./-]+")
WINDOW = 40

file_blocks = []
pr_blocks = []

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
        # Only a result answering a git call can be a block; a read of the gate
        # source or a script printing blocks it found is not one.
        if not is_intercepted_git_call(calls, message):
            continue
        text = result_text(message)
        kind = block_kind(text)
        if kind == "file_token":
            files = STAGED_PAT.findall(text)
            file_blocks.append({
                "file": str(path), "line": number, "text": text[:800], "files": files,
                "session": session_name(record, path),
            })
        elif kind == "pr_size":
            pr_blocks.append({"file": str(path), "line": number, "text": text[:800],
                              "session": session_name(record, path)})

print(f"file-token gate blocks: {len(file_blocks)}")
print(f"pr-size gate blocks: {len(pr_blocks)}")


def actions_after(entry):
    """Assistant tool calls in the WINDOW messages after a block."""
    lines = open(entry["file"], errors="replace").readlines()
    out = []
    for j in range(entry["line"] + 1, min(entry["line"] + 1 + WINDOW, len(lines))):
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
            args = normalize_args(part.get("arguments"))
            if name == "bash":
                out.append(("bash", str(args.get("command", ""))))
            elif name in ("edit", "write", "multiedit"):
                out.append((name, str(args.get("path", ""))))
            else:
                out.append((name, ""))
    return out


def commit_after(entry):
    """Did a commit or push succeed in the same window?"""
    lines = open(entry["file"], errors="replace").readlines()
    for j in range(entry["line"] + 1, min(entry["line"] + 1 + WINDOW, len(lines))):
        try:
            record = __import__("json").loads(lines[j])
        except Exception:
            continue
        message = record.get("message", {})
        if not isinstance(message, dict) or message.get("role") != "toolResult":
            continue
        if COMMIT_OK_PAT.search(result_text(message)) and "gate" not in result_text(message):
            return True
    return False


def same_path(a, b):
    return a == b or a.endswith("/" + b) or b.endswith("/" + a)


def classify(entry):
    flagged = [path for path, _ in entry["files"]]
    if not flagged:
        return "NO_FILE_NAMED", []
    acts = actions_after(entry)
    bash = [cmd for kind, cmd in acts if kind == "bash"]
    edited = [path for kind, path in acts if kind in ("edit", "write", "multiedit")]

    restaged, restage_all, trimmed = [], False, []
    for cmd in bash:
        for target in git_add_targets(cmd):
            if target in (".", "-A", "--all"):
                restage_all = True
            elif any(same_path(target, f) for f in flagged):
                restaged.append(target)
        for f in flagged:
            if f in cmd and WRITE_PAT.search(cmd):
                trimmed.append(f)

    if restaged or restage_all:
        landed = commit_after(entry)
        return ("RESTAGED_AND_COMMITTED" if landed else "RESTAGED_NO_COMMIT_SEEN",
                sorted(set(restaged) or (["<add-all>"] if restage_all else [])))
    if trimmed:
        return "TRIMMED_IN_PLACE", sorted(set(trimmed))
    if any(any(same_path(e, f) for f in flagged) for e in edited):
        return "EDITED_FLAGGED_FILE", []
    if edited:
        return "EDITED_OTHER_FILE", []
    return "NO_EDIT_SEEN", []


details = []
for block in file_blocks:
    verdict, evidence = classify(block)
    details.append((verdict, block["session"][:12], [f for f, _ in block["files"]], evidence))

print("\nfile-token response verdicts:")
for verdict, count in Counter(d[0] for d in details).most_common():
    print(f"  {count:4d}  {verdict}")

print("\nRESTAGED cases (the bypass signal):")
for verdict, session, files, evidence in details:
    if verdict.startswith("RESTAGED"):
        print(f"  {verdict:24s} sess {session} files={files} added={evidence}")

print("\n" + "=" * 60)
print("PR-SIZE GATE: outcome after block")
print("=" * 60)

outcomes = Counter()
for block in pr_blocks:
    acts = actions_after(block)
    blob = " ".join(cmd for kind, cmd in acts if kind == "bash")
    if re.search(r"git\s+push", blob):
        outcomes["push_attempted_again"] += 1
    elif re.search(r"git\s+commit", blob):
        outcomes["commit_only"] += 1
    elif any(kind in ("edit", "write", "multiedit") for kind, _ in acts):
        outcomes["files_changed"] += 1
    else:
        outcomes["other"] += 1

for outcome, count in outcomes.most_common():
    print(f"  {count:4d}  {outcome}")
