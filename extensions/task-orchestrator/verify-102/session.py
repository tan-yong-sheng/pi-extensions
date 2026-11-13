#!/usr/bin/env python3
"""Scenario driver: run ONE headless pi session (cwd=RUN_DIR) that performs
a scripted sequence of subagent dispatch + bg_task steer/followup/wait, all
in one process so the per-session pueue group stays alive the whole time.

The prompt is a numbered instruction list; pi -p processes each positional
message in order. We pass each step as a separate positional arg.
"""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

REPO = Path("/home/tys203831/.pi/agent/.worktrees/verify%2Ftask-orchestrator-cc-102")
HARNESS = REPO / "extensions" / "task-orchestrator" / "verify-102"
RUN_DIR = HARNESS / "run"
EVIDENCE = HARNESS / "evidence"
AGENT_DIR = "/home/tys203831/.pi/agent/.scratch/cc-briefs/impl102/agent"
MODEL = "magpie/group/router-coding"


def run_session(label, steps, timeout=600, thinking="off", cwd=None):
    """steps: list of instruction strings, each becomes a positional prompt.
    cwd overrides RUN_DIR (used for the flag-off run dir)."""
    cwd = cwd or RUN_DIR
    out_path = EVIDENCE / f"{label}-session.out"
    err_path = EVIDENCE / f"{label}-session.err"
    # script -c takes the command as one string; build it carefully.
    pi_cmd = ("pi --mode json -p --no-session "
              f"--model {MODEL} --thinking {thinking} "
              + " ".join(json.dumps(s) for s in steps))
    full = f"cd {cwd} && PI_CODING_AGENT_DIR={AGENT_DIR} script -q -c {json.dumps(pi_cmd)} /dev/null"
    env = dict(os.environ)
    env["PI_CODING_AGENT_DIR"] = AGENT_DIR
    print(f"[{time.strftime('%H:%M:%S')}] session[{label}] starting ({len(steps)} steps)", flush=True)
    with open(out_path, "w") as fo, open(err_path, "w") as fe:
        # start_new_session puts the shell and everything it spawns
        # (script(1), pi) into their own process group, so the timeout
        # below can kill the whole tree. Without it, killing the shell
        # leaves the pi child running and holding the log files open.
        p = subprocess.Popen(full, shell=True, stdout=fo, stderr=fe, env=env,
                             start_new_session=True)
        try:
            rc = p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Kill the group, not just the shell: p.kill() alone signals
            # only the direct child, and the descendants that actually
            # hold the pipes keep running.
            try:
                os.killpg(os.getpgid(p.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                p.kill()
            p.wait()
            rc = -1
    print(f"[{time.strftime('%H:%M:%S')}] session[{label}] done rc={rc}", flush=True)
    return rc, out_path, err_path


def parse_turn_texts(path):
    texts = []
    for line in Path(path).read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        if d.get("type") == "turn_end":
            for c in d.get("message", {}).get("content", []):
                if isinstance(c, dict) and c.get("type") == "text":
                    texts.append(c.get("text", ""))
    return texts


def parse_tool_calls(path):
    """Extract tool calls (name + key args) from the stream."""
    calls = []
    for line in Path(path).read_text(errors="replace").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        # assistant message with toolCall content
        msg = d.get("message", {})
        if msg.get("role") == "assistant":
            for c in msg.get("content", []):
                if isinstance(c, dict) and c.get("type") == "toolCall":
                    calls.append({"name": c.get("name"),
                                  "arguments": c.get("arguments")})
        # message_end assistant
        if d.get("type") == "message_end":
            m = d.get("message", {})
            if m.get("role") == "assistant":
                for c in m.get("content", []):
                    if isinstance(c, dict) and c.get("type") == "toolCall":
                        calls.append({"name": c.get("name"),
                                      "arguments": c.get("arguments")})
    return calls


if __name__ == "__main__":
    label = sys.argv[1]
    steps_file = sys.argv[2]
    steps = json.loads(Path(steps_file).read_text())
    timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 600
    cwd = sys.argv[4] if len(sys.argv) > 4 else None
    run_session(label, steps, timeout=timeout, cwd=cwd)
