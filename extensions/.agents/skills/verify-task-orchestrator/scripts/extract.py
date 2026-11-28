#!/usr/bin/env python3
"""Extract durable evidence from a session .out JSONL stream: command lines,
steer/followup tool results, child log tails, and final answers.

Usage: python3 extract.py <label>

Environment:
  ORCH_EVIDENCE   evidence dir (default: <skill>/evidence) — must match the dir
                  session.py wrote to
"""
import json
import os
import re
import sys
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
EVIDENCE = Path(os.environ.get("ORCH_EVIDENCE", SKILL / "evidence"))


def iter_events(path):
    for line in Path(path).read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            yield json.loads(line)
        except Exception:
            continue


def tool_results(path):
    """Yield (toolName, text) for every toolResult message."""
    for d in iter_events(path):
        msg = d.get("message", {})
        if msg.get("role") == "toolResult":
            name = msg.get("toolName", "?")
            txt = "".join(c.get("text", "") for c in msg.get("content", [])
                          if isinstance(c, dict) and c.get("type") == "text")
            yield name, txt


def tool_calls(path):
    """Yield (toolName, arguments) for every assistant toolCall."""
    for d in iter_events(path):
        msg = d.get("message", {})
        if msg.get("role") != "assistant":
            continue
        for c in msg.get("content", []):
            if isinstance(c, dict) and c.get("type") == "toolCall":
                yield c.get("name", "?"), c.get("arguments") or {}


def turn_texts(path):
    for d in iter_events(path):
        if d.get("type") == "turn_end":
            for c in d.get("message", {}).get("content", []):
                if isinstance(c, dict) and c.get("type") == "text":
                    yield c.get("text", "")


def extract(label):
    out = EVIDENCE / f"{label}-session.out"
    evidence = {"label": label, "command_lines": [], "steer_results": [],
                "followup_results": [], "child_logs": [], "turn_texts": [],
                "subagent_calls": [], "subagent_results": [], "bg_task_results": []}
    for name, args in tool_calls(out):
        if name == "subagent":
            evidence["subagent_calls"].append(
                {k: args.get(k) for k in ("agent", "id", "op", "background", "onCompletion", "delay") if k in args})
    for name, txt in tool_results(out):
        if name == "subagent":
            evidence["subagent_results"].append(txt[:1200])
        if name == "bg_task":
            # Keep the TAIL: a status result starts with the command line and
            # early events, so the child's final answer — the thing a reviewer
            # needs — sits at the end. The head is in the raw session.out.
            evidence["bg_task_results"].append(txt[-8000:])

        if "command:" in txt and "runner.ts" in txt or ("command:" in txt and "pi --mode" in txt):
            # capture the command line
            m = re.search(r"command: (.+)", txt)
            if m:
                evidence["command_lines"].append(m.group(1).strip())
        if "Steer " in txt or "steer" in txt.lower() and "refused" in txt.lower():
            evidence["steer_results"].append(txt[:600])
        if "Follow-up" in txt or "follow-up" in txt.lower() and ("queued" in txt.lower() or "refused" in txt.lower()):
            evidence["followup_results"].append(txt[:600])
        # child log tail embedded in status output
        if "--- tail" in txt:
            evidence["child_logs"].append(txt[:4000])
    evidence["turn_texts"] = list(turn_texts(out))
    # dedupe command lines
    evidence["command_lines"] = list(dict.fromkeys(evidence["command_lines"]))
    dst = EVIDENCE / f"{label}-extracted.json"
    dst.write_text(json.dumps(evidence, indent=2))
    print(f"wrote {dst}: {len(evidence['command_lines'])} cmdlines, "
          f"{len(evidence['steer_results'])} steer, "
          f"{len(evidence['followup_results'])} followup, "
          f"{len(evidence['child_logs'])} childlogs, "
          f"{len(evidence['subagent_calls'])} subagent calls, "
          f"{len(evidence['subagent_results'])} subagent results, "
          f"{len(evidence['bg_task_results'])} bg_task results, "
          f"{len(evidence['turn_texts'])} turns")
    return evidence


if __name__ == "__main__":
    extract(sys.argv[1])