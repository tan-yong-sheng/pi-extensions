#!/usr/bin/env python3
"""check-links.py — fail on a broken relative markdown link in the kit docs.

A link is broken when its target file does not exist. Absolute URLs and
mailto: links are skipped: this checker has no network access and none is
needed, because the failure mode it catches is a renamed file whose old name
is still referenced in the index.

Usage: scripts/check-links.py [root]
Exit: 0 when every relative link resolves, 1 when a link is broken,
2 when the root is not a directory.
"""
from __future__ import annotations

import os
import re
import sys

# Only .md file targets are checked. Anchors (the #fragment), images and
# bare URLs are out of scope: the kit's docs link to files, not to line
# fragments.
#
# The destination may be a bare word, an angle-bracketed path (which can
# contain spaces), optionally followed by a quoted or parenthesised link
# title:
#   [a](guide.md)  [a](guide.md "Setup")  [a](<my guide.md>)  [a](guide.md#install)
LINK = re.compile(
    r"\]\(\s*(<[^>\n]*>|[^\s)]+)"
    r"(?:\s+(?:\"[^\"\n]*\"|'[^'\n]*'|\([^)\n]*\)))?"
    r"\s*\)"
)

# Any URI scheme (https:, mailto:, …) is external and skipped.
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")

# Fenced blocks and inline spans show syntax, not links; a `](path)` inside
# one is an example and must not be reported as broken.
FENCE = re.compile(r"(?ms)^[ \t]*```.*?^[ \t]*```[^\n]*$")
INLINE_CODE = re.compile(r"`[^`\n]*`")

SKIP_DIRS = {".git", "node_modules", ".worktrees"}


def markdown_files(root: str) -> list[str]:
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name.endswith(".md"):
                found.append(os.path.join(dirpath, name))
    return sorted(found)


def link_target(raw: str) -> str | None:
    """Return the file an inline link points at, or None to skip it."""
    dest = raw
    if dest.startswith("<") and dest.endswith(">"):
        dest = dest[1:-1]
    # Drop the fragment; anchors are out of scope for a file checker. An
    # escaped \\# is part of the name, not a fragment marker.
    dest = re.split(r"(?<!\\)#", dest, maxsplit=1)[0]
    if not dest.endswith(".md") or SCHEME.match(dest):
        return None
    # Markdown backslash escapes: \\  is a literal space in the filename.
    return re.sub(r"\\(.)", r"\1", dest)


def main() -> int:
    root = sys.argv[1] if len(sys.argv) > 1 else "."
    if not os.path.isdir(root):
        print(f"ERROR: {root} is not a directory", file=sys.stderr)
        return 2
    broken: list[tuple[str, str]] = []

    for path in markdown_files(root):
        with open(path, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
        for match in LINK.finditer(INLINE_CODE.sub("", FENCE.sub("", text))):
            target = link_target(match.group(1))
            if target is None:
                continue
            base = os.path.dirname(path)
            # A relative link resolves against the document that
            # holds it; falling back to the kit root would pass a link
            # that is actually broken inside a nested directory.
            candidate = os.path.normpath(os.path.join(base, target))
            if not os.path.isfile(candidate):
                broken.append((path, target))

    if not broken:
        print("OK: every relative markdown link resolves")
        return 0

    for path, target in broken:
        print(f"BROKEN {path} -> {target}")
    print(f"\n{len(broken)} broken link(s)")
    return 1


if __name__ == "__main__":
    sys.exit(main())
