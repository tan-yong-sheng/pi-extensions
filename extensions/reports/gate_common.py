#!/usr/bin/env python3
"""Shared parsing for the gate analysis scripts.

Six scripts used to re-implement the same three things slightly differently, and
each copy got one of them wrong: where the sessions live, how to tell a real
gate block from a grep hit, and how to read the paths off a `git add`. The
constants mirror extensions/lib/repo-gates.ts so the analysis and the gate agree
on what counts.
"""
import json
import os
import pathlib
import re

TOKEN_LIMIT = 5000
BYTES_PER_TOKEN = 4
MAX_BYTES = TOKEN_LIMIT * BYTES_PER_TOKEN
LEGACY_GROWTH_TOLERANCE_BYTES = 512

# DEFAULT_FILE_SIZE_CONFIG.skip in extensions/lib/repo-gates.ts.
SKIP_GLOBS = (
    "**/package-lock.json",
    "**/bun.lock",
    "**/bun.lockb",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/*.snap",
    "**/node_modules/**",
)

# The gate's block reason is the whole tool result and always ends with its
# instructions. Three wordings shipped over the window: the current one and two
# earlier ones, so each kind accepts every head and every tail it ever used. A
# grep or read of the gate source shows the templates instead (they interpolate
# `${...}`, so they never match), and an analysis script's own printed summary
# starts with different words, so both stay out of the count.
BLOCK_SIGNATURES = {
    "file_token": (
        re.compile(r"^\s*file-token gate: (?:\d+ staged|the following staged)"),
        ("How to split this file:",),
    ),
    "pr_size": (
        re.compile(r"^\s*pr-size gate: this push is over the PR budget vs "),
        ("PR size policy (changed lines vs base", "How to split this change:"),
    ),
    "divergence": (
        re.compile(r"^\s*divergence gate: this branch conflicts with "),
        ("Rebase or merge the base first:",),
    ),
}

GIT_ADD = re.compile(r"\bgit\s+add\b([^;&|\n]*)")


def sessions_dir():
    """Transcripts location, override with AUDIT_SESSIONS_DIR."""
    override = os.environ.get("AUDIT_SESSIONS_DIR")
    if override:
        return pathlib.Path(override)
    return pathlib.Path.home() / ".pi" / "agent" / "sessions"


def iter_sessions(root=None):
    return sorted(pathlib.Path(root or sessions_dir()).glob("*/*.jsonl"))


def iter_messages(path):
    """Yield (line_number, record, message) for records that carry a message."""
    with open(path, errors="replace") as handle:
        for number, line in enumerate(handle):
            if '"message"' not in line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            message = record.get("message")
            if isinstance(message, dict):
                yield number, record, message


def result_text(message):
    content = message.get("content", [])
    if isinstance(content, list):
        return "".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return content if isinstance(content, str) else ""


def block_kind(text):
    """Kind of gate block this tool result carries, or None.

    One tool call is blocked by at most one gate, so a real block result carries
    exactly one `gate:` line. An analysis script that prints several blocks it
    found carries several, and stays out of the count.
    """
    if text.count("gate:") != 1:
        return None
    for kind, (head, tails) in BLOCK_SIGNATURES.items():
        if head.search(text) and any(tail in text for tail in tails):
            return kind
    return None


def session_name(record, path):
    return record.get("sessionId") or os.path.basename(str(path))


def tokens_for(size):
    return -(-size // BYTES_PER_TOKEN)


def matches_glob(pattern, path):
    """Port of matchesGlob: `**/` is zero or more directories, `*` one segment."""
    regex = re.escape(pattern)
    regex = regex.replace(r"\*\*/", "\x01")
    regex = regex.replace(r"\*\*", "\x02")
    regex = regex.replace(r"\*", "[^/]*")
    regex = regex.replace("\x01", "(?:.*/)?")
    regex = regex.replace("\x02", ".*")
    return re.fullmatch(regex, path) is not None


def is_skipped(path):
    return any(matches_glob(pattern, path) for pattern in SKIP_GLOBS)


# The gates intercept git write operations, and agents usually run them inside a
# compound command (`cd dir && git add ... && git commit`), so the match is a
# search, not an anchor. Read-only git (status, log, diff) is not intercepted.
GIT_CALL = re.compile(
    r"\bgit\s+(?:--?\S+\s+)*"
    r"(?:add|commit|push|merge|rebase|stash|cherry-pick|revert|am|apply|"
    r"checkout|switch|restore|rm|mv|tag|branch|reset|clean|pull|fetch|clone|init)\b"
)


def normalize_args(arguments):
    """Coerce a toolCall's arguments to a dict.

    Most transcripts store it as an object; a few store it as a JSON string,
    and an empty or non-object value must not crash the caller.
    """
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments)
        except ValueError:
            return {}
    return arguments if isinstance(arguments, dict) else {}


def tool_call_index(path):
    """toolCallId -> (tool name, arguments) for one session file."""
    index = {}
    for _number, record, message in iter_messages(path):
        if message.get("role") != "assistant":
            continue
        for part in message.get("content", []):
            if isinstance(part, dict) and part.get("type") == "toolCall":
                index[part.get("id")] = (part.get("name", ""),
                                         normalize_args(part.get("arguments")))
    return index


def is_intercepted_git_call(index, message):
    """True when this tool result answers a bash call that ran git.

    The file-token and pr-size gates only fire on git commands, so a result that
    merely quotes the gate text (a read of the gate source, or a script that
    prints blocks it found) is not a block. Matching the result to the call that
    produced it separates the two.
    """
    call_id = message.get("toolCallId")
    if not call_id or call_id not in index:
        return False
    name, arguments = index[call_id]
    if name != "bash":
        return False
    return bool(GIT_CALL.search(str(arguments.get("command", ""))))


def git_add_targets(command):
    """Every path argument of every `git add` in one shell command.

    Splitting on the whole trailing run rather than taking the last token keeps
    multi-argument adds; `.` / `-A` / `--all` mean "everything" and are reported
    by their own names so callers can decide what that implies.
    """
    targets = []
    for match in GIT_ADD.finditer(command):
        for arg in match.group(1).split():
            arg = arg.strip("'\"").strip()
            if not arg or arg.startswith("-"):
                continue
            targets.append(arg)
    return targets
