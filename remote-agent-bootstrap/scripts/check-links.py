#!/usr/bin/env python3
"""check-links.py — fail on a broken relative markdown link in the kit docs.

A link is broken when its target file does not exist. Absolute URLs and
mailto: links are skipped: this checker has no network access and none is
needed, because the failure mode it catches is a renamed file whose old name
is still referenced in the index.

Usage: scripts/check-links.py [root]
Exit: 0 when every relative link resolves, 1 otherwise.
"""
from __future__ import annotations

import os
import re
import sys

# Only .md targets are checked. Anchors, images and bare URLs are out of
# scope: the kit's docs link to files, not to line fragments.
LINK = re.compile(r"\]\(([^)#\s]+\.md)\)")

SKIP_DIRS = {".git", "node_modules", ".worktrees"}


def markdown_files(root: str) -> list[str]:
    found: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if name.endswith(".md"):
                found.append(os.path.join(dirpath, name))
    return sorted(found)


def main() -> int:
    root = sys.argv[1] if len(sys.argv) > 1 else "."
    broken: list[tuple[str, str]] = []

    for path in markdown_files(root):
        with open(path, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
        for target in LINK.findall(text):
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            base = os.path.dirname(path)
            candidates = [
                os.path.normpath(os.path.join(base, target)),
                os.path.normpath(os.path.join(root, target)),
            ]
            if not any(os.path.isfile(c) for c in candidates):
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
