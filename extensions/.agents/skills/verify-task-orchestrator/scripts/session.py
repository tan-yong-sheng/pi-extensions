#!/usr/bin/env python3
"""Scenario driver: run ONE headless pi session (cwd = run dir) that performs a
scripted sequence of subagent dispatch + bg_task steer/followup/wait, all in one
process so the per-session pueue group stays alive the whole time.

The prompt is a numbered instruction list; `pi -p` processes each positional
message in order. We pass each step as a separate positional arg.

Usage:
  python3 session.py <label> <scenarios/name.json> [timeout] [run dir]

Environment:
  ORCH_AGENT_DIR   Pi agent dir with working auth (or PI_CODING_AGENT_DIR)
  ORCH_MODEL       model id (default: magpie/group/router-coding)
  ORCH_EVIDENCE    evidence dir (default: <skill>/evidence)
"""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

SKILL = Path(__file__).resolve().parent.parent
RUN_DIR = SKILL / "run"
EVIDENCE = Path(os.environ.get("ORCH_EVIDENCE", SKILL / "evidence"))
AGENT_DIR = os.environ.get("ORCH_AGENT_DIR") or os.environ.get("PI_CODING_AGENT_DIR")
MODEL = os.environ.get("ORCH_MODEL", "magpie/group/router-coding")


def kill_tree(p):
    """Kill the whole process group p leads, not just p itself.

    Popen(shell=True) makes p a shell whose descendants are script(1) and pi.
    Signalling only p leaves those descendants running with the log files open,
    so the harness would leak a tree on every failure path. start_new_session=True
    gave p its own group, so the group kill takes the whole tree down.

    Never raises: a group that is already gone is the outcome we wanted.
    """
    try:
        # p.pid is the process-group ID (start_new_session=True), so signal the
        # group directly. getpgid() would race a leader that exits before the
        # lookup while descendants remain, stranding them.
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError, OSError):
        return


def reap(p):
    """Collect the killed tree without blocking if something already escaped."""
    try:
        p.wait(timeout=10)
    except Exception:
        pass


def run_session(label, steps, timeout=600, thinking="off", cwd=None):
    """steps: list of instruction strings, each becomes a positional prompt.
    cwd overrides RUN_DIR (used for the flag-off run dir)."""
    cwd = cwd or RUN_DIR
    EVIDENCE.mkdir(parents=True, exist_ok=True)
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
        # start_new_session puts the shell and everything it spawns (script(1),
        # pi) into their own process group, so the tree can be killed as a unit.
        # Without it, killing the shell leaves the pi child running and holding
        # the log files open.
        p = subprocess.Popen(full, shell=True, stdout=fo, stderr=fe, env=env,
                             start_new_session=True)
        try:
            rc = p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            kill_tree(p)
            reap(p)
            rc = -1
        except BaseException:
            # Any other exit — a KeyboardInterrupt from the operator, most of
            # all — must kill the tree too. start_new_session took the child out
            # of our foreground group, so Ctrl-C no longer reaches it: without
            # this the tree is orphaned and keeps writing to log files this
            # function is about to close.
            kill_tree(p)
            reap(p)
            raise
    print(f"[{time.strftime('%H:%M:%S')}] session[{label}] done rc={rc}", flush=True)
    return rc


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
    if not AGENT_DIR:
        sys.exit("ORCH_AGENT_DIR (or PI_CODING_AGENT_DIR) is not set — see SKILL.md, 'What you need before a run'")
    label = sys.argv[1]
    steps_file = sys.argv[2]
    steps = json.loads(Path(steps_file).read_text())
    timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 600
    cwd = sys.argv[4] if len(sys.argv) > 4 else None
    sys.exit(0 if run_session(label, steps, timeout=timeout, cwd=cwd) == 0 else 1)