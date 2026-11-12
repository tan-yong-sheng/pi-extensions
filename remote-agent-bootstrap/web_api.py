#!/usr/bin/env python3
"""Local web API for Remote Agent Bootstrap.

Serves the operator UI on 127.0.0.1 only and executes the existing Bash
actions by invoking main.sh with the same CLI flags the interactive menu uses.

Design constraints:
  * Python stdlib only (http.server, json, subprocess, secrets).
  * Bind to loopback only. The UI is not exposed to the network.
  * A one-time token in the URL prevents other local processes from driving
    destructive fleet actions by hitting a well-known port.
  * Every action is a thin wrapper around main.sh's existing CLI flags, so the
    web UI cannot do anything the CLI cannot.

Endpoints
  GET  /            -> the operator UI HTML (from WEB_UI_HTML env or --html)
  GET  /api/state   -> JSON snapshot: targets, action list, last run status
  POST /api/action  -> {"action": "dry-run"|"emit-plan"|"fleet-status"}
  GET  /api/log     -> Server-Sent Events stream of the running action's output

Run:
  ./main.sh --ui            # starts this server and opens the browser
  python3 app.py            # launcher (preferred)
  python3 web_api.py --port 8377 --html /path/to/file.html
"""

from __future__ import annotations

import argparse
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

DIR = Path(__file__).resolve().parent
MAIN_SH = DIR / "main.sh"
VMS_FILE = DIR / "vms.txt"

# Actions the UI may request. These map 1:1 to main.sh CLI flags; anything
# else is rejected so the web surface cannot invent new behaviour.
#
# ONLY non-interactive actions belong here. deploy_targets() prompts for the
# gateway URL, API key and Tailscale key with `read -p`; uninstall_targets()
# prompts for a yes/no confirmation. The API runs main.sh with no TTY, so
# those would block forever on stdin — and, worse, a browser must never hold
# fleet credentials. Those two stay terminal-only by design.
ACTIONS = {
    "dry-run": ["--dry-run"],
    "emit-plan": ["--emit-plan"],
    # Fleet status is a read-only measurement of the real hosts. It is safe to
    # expose: it reveals only what an operator can already see over SSH.
    "fleet-status": ["--fleet-status"],
}


class RunState:
    """Tracks the currently running action and its captured output."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.running: str | None = None
        self.started_at: float | None = None
        self.finished_at: float | None = None
        self.returncode: int | None = None
        self.lines: list[str] = []
        self.subscribers: list[queue.Queue] = []  # type: ignore[name-defined]

    def start(self, action: str) -> bool:
        with self.lock:
            if self.running is not None:
                return False
            self.running = action
            self.started_at = time.time()
            self.finished_at = None
            self.returncode = None
            self.lines = []
        return True

    def append(self, line: str) -> None:
        with self.lock:
            self.lines.append(line)
            subs = list(self.subscribers)
        for q in subs:
            try:
                q.put_nowait(line)
            except Exception:
                pass

    def finish(self, rc: int) -> None:
        with self.lock:
            self.running = None
            self.finished_at = time.time()
            self.returncode = rc
        self.append(f"\x1b[36m[done] exit={rc}\x1b[0m")

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "running": self.running,
                "started_at": self.started_at,
                "finished_at": self.finished_at,
                "returncode": self.returncode,
                "line_count": len(self.lines),
            }


STATE = RunState()
TOKEN = secrets.token_urlsafe(24)


def read_targets() -> list[str]:
    """Parse vms.txt into the target list the UI shows."""
    out = []
    if not VMS_FILE.exists():
        return out
    for raw in VMS_FILE.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        out.append(line)
    return out


def read_fleet_status() -> dict:
    """Return measured fleet facts by asking main.sh for them.

    The measurement lives in the Bash layer on purpose: main.sh already owns
    target parsing and SSH probing, so the web surface stays a thin wrapper
    and cannot drift from what the CLI reports.
    """
    try:
        proc = subprocess.run(
            ["bash", str(MAIN_SH), "--fleet-status"],
            cwd=str(DIR),
            capture_output=True,
            text=True,
            timeout=180,
        )
    except subprocess.TimeoutExpired:
        return {"targets": [], "error": "fleet status timed out"}
    except Exception as exc:  # pragma: no cover - defensive
        return {"targets": [], "error": f"fleet status failed: {exc}"}

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        return {"targets": [], "error": err or f"exit {proc.returncode}"}

    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError:
        return {"targets": [], "error": "could not parse fleet status JSON"}
    return payload


def run_action(action: str) -> None:
    """Execute one main.sh CLI action, streaming stdout into STATE."""
    args = ACTIONS.get(action)
    if args is None:
        STATE.append(f"\x1b[31m[error] unknown action: {action}\x1b[0m")
        STATE.finish(2)
        return

    STATE.append(f"\x1b[36m[api] ./main.sh {' '.join(args)}\x1b[0m")
    try:
        proc = subprocess.Popen(
            ["bash", str(MAIN_SH), *args],
            cwd=str(DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
    except Exception as exc:  # pragma: no cover - defensive
        STATE.append(f"\x1b[31m[error] failed to start main.sh: {exc}\x1b[0m")
        STATE.finish(1)
        return

    if proc.stdout is None:
        STATE.append("\x1b[31m[error] main.sh produced no output stream\x1b[0m")
        STATE.finish(1)
        return

    for line in proc.stdout:
        STATE.append(line.rstrip("\n"))
    rc = proc.wait()
    STATE.finish(rc)


class Handler(BaseHTTPRequestHandler):
    server_version = "RemoteAgentBootstrap/0.1"
    protocol_version = "HTTP/1.1"

    # -- helpers -----------------------------------------------------------

    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, obj: dict) -> None:
        body = json.dumps(obj).encode()
        self._send(code, body, "application/json; charset=utf-8")

    def _authed(self) -> bool:
        qs = parse_qs(urlparse(self.path).query)
        return qs.get("token", [""])[0] == TOKEN

    # -- routes ------------------------------------------------------------

    def do_GET(self) -> None:  # noqa: N802 (stdlib naming)
        path = urlparse(self.path).path
        if path == "/":
            self._serve_ui()
            return
        if path == "/api/state":
            if not self._authed():
                self._json(403, {"error": "bad token"})
                return
            self._json(200, self._state_payload())
            return
        if path == "/api/fleet":
            if not self._authed():
                self._json(403, {"error": "bad token"})
                return
            self._json(200, read_fleet_status())
            return
        if path == "/api/log":
            self._stream_log()
            return
        self._json(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path != "/api/action":
            self._json(404, {"error": "not found"})
            return
        if not self._authed():
            self._json(403, {"error": "bad token"})
            return
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid JSON"})
            return

        action = payload.get("action")
        if action not in ACTIONS:
            self._json(400, {"error": f"unknown action: {action!r}"})
            return
        if STATE.running is not None:
            self._json(409, {"error": f"already running: {STATE.running}"})
            return
        if not STATE.start(action):
            self._json(409, {"error": "could not start action"})
            return

        threading.Thread(target=run_action, args=(action,), daemon=True).start()
        self._json(202, {"ok": True, "action": action})

    # -- handlers ----------------------------------------------------------

    def _serve_ui(self) -> None:
        html_path = os.environ.get("WEB_UI_HTML")
        if not html_path:
            self._json(500, {"error": "WEB_UI_HTML not set"})
            return
        try:
            body = Path(html_path).read_bytes()
        except OSError as exc:
            self._json(500, {"error": f"cannot read UI: {exc}"})
            return
        self._send(200, body, "text/html; charset=utf-8")

    def _state_payload(self) -> dict:
        return {
            "actions": sorted(ACTIONS),
            "targets": read_targets(),
            "run": STATE.snapshot(),
        }

    def _stream_log(self) -> None:
        """Server-Sent Events: replay buffer then follow live lines."""
        if not self._authed():
            self._json(403, {"error": "bad token"})
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        q: queue.Queue = queue.Queue()
        with STATE.lock:
            backlog = list(STATE.lines)
            STATE.subscribers.append(q)

        try:
            for line in backlog:
                self._sse(line)
            self._sse("")  # event boundary

            idle = 0
            while True:
                try:
                    line = q.get(timeout=15)
                    self._sse(line)
                    idle = 0
                except queue.Empty:
                    # keep-alive comment so proxies don't close the stream
                    self.wfile.write(b": keep-alive\n\n")
                    self.wfile.flush()
                    idle += 1
                    if idle > 40:  # ~10 min with no client disconnect detection
                        break
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with STATE.lock:
                if q in STATE.subscribers:
                    STATE.subscribers.remove(q)

    def _sse(self, line: str) -> None:
        # escape newlines inside the data payload
        payload = line.replace("\r", "")
        self.wfile.write(f"data: {payload}\n\n".encode())
        self.wfile.flush()

    def log_message(self, fmt: str, *args) -> None:  # quieter logs
        sys.stderr.write("[web-api] " + (fmt % args) + "\n")


def is_loopback(host: str) -> bool:
    """True when the host is a loopback address the console may bind.

    The console holds fleet detail and drives fleet actions. Binding it to
    anything routable would expose that to the network, so the host is
    validated rather than trusted. "localhost" is accepted because it is a
    loopback alias, not a routable address.
    """
    return host in ("127.0.0.1", "localhost", "::1")


def serve(
    host: str = "127.0.0.1",
    port: int = 0,
    html_path: str = "",
    open_browser: bool = False,
    banner: bool = True,
) -> int:
    """Start the UI server. Returns a process exit code.

    port=0 asks the OS for a free port, which avoids the "address already in
    use" failure that a fixed port hits whenever two sessions overlap.
    """
    if not is_loopback(host):
        print(
            f"[!] Refusing to bind {host}: the console is loopback-only.",
            file=sys.stderr,
        )
        print("    Use --host 127.0.0.1 (the default).", file=sys.stderr)
        return 1

    if html_path:
        os.environ["WEB_UI_HTML"] = html_path
    elif not os.environ.get("WEB_UI_HTML"):
        os.environ["WEB_UI_HTML"] = str(DIR / "ui" / "index.html")

    ui_file = Path(os.environ["WEB_UI_HTML"])
    if not ui_file.exists():
        print(f"[!] UI HTML not found: {ui_file}", file=sys.stderr)
        print(f"    Pass --html /path/to/file.html to point at one.", file=sys.stderr)
        return 1

    httpd = ThreadingHTTPServer((host, port), Handler)
    bound_port = httpd.server_address[1]
    url = f"http://{host}:{bound_port}/?token={TOKEN}"

    if banner:
        print("Remote Agent Bootstrap UI")
        print(f"  url:      {url}")
        print(f"  ui:       {ui_file}")
        print(f"  targets:  {len(read_targets())} configured")
        print(f"  actions:  {', '.join(sorted(ACTIONS))}")
        print("  loopback only — do not expose this port")
        print()

    if open_browser:
        threading.Thread(target=_open_browser, args=(url,), daemon=True).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    finally:
        httpd.server_close()
    return 0


def _open_browser(url: str) -> None:
    """Open the UI in the operator's default browser. Never fatal."""
    try:
        import webbrowser

        webbrowser.open(url)
    except Exception as exc:  # pragma: no cover - environment dependent
        print(f"[!] Could not open a browser automatically: {exc}", file=sys.stderr)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=0,
                    help="TCP port; 0 (default) picks a free one")
    ap.add_argument("--html", default=os.environ.get("WEB_UI_HTML", ""))
    ap.add_argument("--open", action="store_true", help="open the UI in a browser")
    args = ap.parse_args()

    return serve(
        host=args.host,
        port=args.port,
        html_path=args.html,
        open_browser=args.open,
    )


if __name__ == "__main__":
    sys.exit(main())
