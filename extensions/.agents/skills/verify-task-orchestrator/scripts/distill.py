#!/usr/bin/env python3
"""Regenerate the distilled evidence digests under `evidence/distilled/`.

The raw `*-session.out` / `*.jsonl` / `*.err` capture streams are gitignored:
they are ~24 MB of transcript noise per verification round. This script
projects them into small JSON digests that keep every fact the citations in
`RESULTS.md` and `research-answers.md` rely on:

  - the complete event-type set (with `message_start` / `message_update`
    counted rather than listed — those are the bulk of a stream),
  - `stopReason` and `errorMessage` on failed turns,
  - `tool_execution_*` results and errors,
  - `queue_update` steering / follow-up payloads,
  - the session header (`version`, `id`, `cwd`) and every message entry of a
    pi session transcript.

Assistant prose is truncated to TEXT_LIMIT chars per message: long enough to
quote the cited result strings, short enough that a digest stays reviewable.

Usage:
    python3 distill.py                 # evidence/ -> evidence/distilled/
    python3 distill.py <evidence_dir> <out_dir>

The digests are committed; the raw streams are not. To rebuild from scratch,
re-run `session.py` for each scenario first (that regenerates the raw
streams), then run this script.
"""
import json
import os
import sys

# text truncation limits per source kind
TEXT_LIMIT = 160
SESSION_TEXT_LIMIT = 160

HERE = os.path.dirname(os.path.abspath(__file__))

# raw capture -> digest kind
SOURCES = {
    "flagoff-session.out": "events",
    "flagon-session.out": "events",
    "followup-after-steer-session.out": "events",
    "noauth-events.jsonl": "events",
    "plainpi-events.jsonl": "events",
    "prestart-session.out": "events",
    "q2-followup-end-session.out": "events",
    "q5-window-session.out": "events",
    "refusals2-session.out": "events",
    "resume-events.jsonl": "events",
    "runner-session-events.jsonl": "events",
    "steer-dispatch.out": "events",
    "steer-session.out": "events",
    "runner-session.jsonl": "session",
    "noauth-stderr.txt": "text",
}


def read_lines(path):
    with open(path, encoding="utf-8", errors="replace") as fh:
        return [ln for ln in fh.read().splitlines() if ln.strip()]


def msg_parts(ev):
    """Split an assistant message_end into role/text/stopReason/errorMessage."""
    out = {"role": ev.get("role")}
    msg = ev.get("message") or {}
    if isinstance(msg, dict):
        if msg.get("stopReason"):
            out["stopReason"] = msg["stopReason"]
        if msg.get("errorMessage"):
            out["errorMessage"] = msg["errorMessage"]
        content = msg.get("content")
        if isinstance(content, list):
            texts = [
                c.get("text", "") for c in content
                if isinstance(c, dict) and c.get("type") == "text"
            ]
            content = "\n".join(texts)
        if isinstance(content, str) and content.strip():
            out["text"] = content[:TEXT_LIMIT]
        if msg.get("toolCalls"):
            out["toolCalls"] = [
                {"name": tc.get("name"), "args": str(tc.get("arguments"))[:200]}
                for tc in msg["toolCalls"]
            ]
        if msg.get("customType"):
            out["customType"] = msg["customType"]
        if msg.get("model"):
            out["model"] = msg["model"]
    return out


def distill_events(name, lines):
    """Project a `*.out` / `*.jsonl` event stream, keeping all event types."""
    evs = []
    counters = {}
    for line in lines:
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = ev.get("type")
        if t in ("message_start", "message_update"):
            # counted marker: the type set stays complete without the bulk
            counters[t] = counters.get(t, 0) + 1
            continue
        if t == "message_end":
            d = {"type": t, "turn": ev.get("turn")}
            d.update({k: v for k, v in msg_parts(ev).items() if v is not None})
            evs.append(d)
            continue
        if t == "turn_end":
            d = {"type": t, "turn": ev.get("turn")}
            kept = []
            for tr in ev.get("toolResults") or []:
                k = {}
                if "isError" in tr:
                    k["isError"] = tr["isError"]
                m = tr.get("message") or tr.get("content")
                if isinstance(m, str) and m.strip():
                    k["message"] = m[:TEXT_LIMIT]
                elif isinstance(m, list):
                    texts = [
                        c.get("text", "") for c in m
                        if isinstance(c, dict) and c.get("type") == "text"
                    ]
                    if texts:
                        k["message"] = "\n".join(texts)[:TEXT_LIMIT]
                if "toolName" in tr:
                    k["toolName"] = tr["toolName"]
                if k:
                    kept.append(k)
            if kept:
                d["toolResults"] = kept
            evs.append(d)
            continue
        if t == "queue_update":
            evs.append({"type": t, "steering": ev.get("steering"),
                        "followUp": ev.get("followUp")})
            continue
        if t == "tool_execution_start":
            args = ev.get("args") or {}
            evs.append({
                "type": t,
                "toolName": ev.get("toolName"),
                "args": {k: args.get(k) for k in
                         ("agent", "task", "background", "model",
                          "thinkingLevel", "delay", "action", "id")
                         if k in args},
            })
            continue
        if t == "tool_execution_update":
            evs.append({"type": t, "toolName": ev.get("toolName")})
            continue
        if t == "tool_execution_end":
            result = ev.get("result") or {}
            text = ""
            content = result.get("content")
            if isinstance(content, list):
                text = "\n".join(
                    c.get("text", "") for c in content
                    if isinstance(c, dict) and c.get("type") == "text"
                )
            elif isinstance(content, str):
                text = content
            d = {"type": t, "toolName": ev.get("toolName")}
            if "isError" in ev:
                d["isError"] = ev["isError"]
            if text.strip():
                d["resultText"] = text[:900]
            evs.append(d)
            continue
        if t in ("agent_start", "agent_end", "agent_settled", "turn_start"):
            evs.append({"type": t, "turn": ev.get("turn")}
                       if ev.get("turn") else {"type": t})
            continue
        if t == "session":
            d = {"type": t, "id": ev.get("id")}
            for k in ("version", "cwd", "provider", "model", "gitBranch"):
                if ev.get(k):
                    d[k] = ev[k]
            evs.append(d)
            continue
        # unknown/other types: keep the type name so the set stays complete
        evs.append({"type": t})
    turns = max((e.get("turn") or 0 for e in evs), default=0)
    return {
        "source": name,
        "turns": turns,
        "event_count": len(evs) + sum(counters.values()),
        "marker_counts": counters,
        "event_types": sorted(
            {e["type"] for e in evs if "type" in e} | set(counters)
        ),
        "events": evs,
    }


def distill_session(name, lines):
    """Project a pi session transcript (`*.jsonl`): every entry + message."""
    entries = []
    for line in lines:
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = e.get("type")
        d = {"type": t}
        for k in ("id", "customType", "version", "provider", "modelId",
                  "thinkingLevel"):
            if e.get(k):
                d[k] = e[k]
        msg = e.get("message")
        if isinstance(msg, dict):
            d["role"] = msg.get("role")
            if msg.get("stopReason"):
                d["stopReason"] = msg["stopReason"]
            if msg.get("model"):
                d["model"] = msg["model"]
            if msg.get("errorMessage"):
                d["errorMessage"] = msg["errorMessage"]
            c = msg.get("content")
            if isinstance(c, str):
                if c.strip():
                    d["content"] = c[:SESSION_TEXT_LIMIT]
            elif isinstance(c, list):
                texts = [
                    x.get("text", "") for x in c
                    if isinstance(x, dict) and x.get("type") == "text"
                ]
                if texts:
                    d["content"] = "\n".join(texts)[:SESSION_TEXT_LIMIT]
                d["contentTypes"] = [
                    x.get("type") for x in c if isinstance(x, dict)
                ]
        if t == "custom_message":
            c = e.get("content")
            if isinstance(c, str) and c.strip():
                d["content"] = c[:SESSION_TEXT_LIMIT]
        entries.append(d)
    return {
        "source": name,
        "entry_count": len(entries),
        "entry_types": sorted({e["type"] for e in entries if e.get("type")}),
        "entries": entries,
    }


def distill_text(name, lines):
    return {"source": name, "lines": lines}


def digest_name(source):
    return source.replace(".out", "").replace(".jsonl", "").replace(".txt", "") + ".json"


def main():
    argv = sys.argv[1:]
    if len(argv) == 2:
        evidence_dir, out_dir = argv[0], argv[1]
    elif len(argv) == 1:
        evidence_dir, out_dir = argv[0], os.path.join(argv[0], "distilled")
    else:
        evidence_dir = os.path.normpath(os.path.join(HERE, "..", "evidence"))
        out_dir = os.path.join(evidence_dir, "distilled")
    os.makedirs(out_dir, exist_ok=True)

    missing = []
    for source in SOURCES:
        path = os.path.join(evidence_dir, source)
        if not os.path.exists(path):
            missing.append(source)
            continue
        lines = read_lines(path)
        kind = SOURCES[source]
        if kind == "events":
            doc = distill_events(source, lines)
        elif kind == "session":
            doc = distill_session(source, lines)
        else:
            doc = distill_text(source, lines)
        out_path = os.path.join(out_dir, digest_name(source))
        with open(out_path, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, indent=1, ensure_ascii=False)
            fh.write("\n")
        print(f"{digest_name(source)} {os.path.getsize(out_path)} bytes")

    if missing:
        print("\nmissing raw streams (re-run session.py to regenerate):",
              ", ".join(missing), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
