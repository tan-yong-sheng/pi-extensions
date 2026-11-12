#!/usr/bin/env python3
"""Remote Agent Bootstrap — operator UI launcher.

Start the web UI with no arguments:

    python3 app.py

That serves the bundled UI (ui/index.html) on 127.0.0.1, on a free port the OS
picks, and opens it in your default browser. Nothing to configure.

This is a thin launcher over web-api.py. It exists so the common case is one
short command with no environment variables and no port to remember.

    python3 app.py                  # serve + open the browser (default)
    python3 app.py --no-open        # serve only; print the URL
    python3 app.py --port 9000      # pin a port
    python3 app.py --html FILE      # serve a different UI file
    python3 app.py --print-url      # print the URL and exit (for scripting)

Security notes:
  * The server binds to 127.0.0.1 only. It is never exposed to the network.
  * Every request needs a one-time token that is printed at startup and
    carried in the URL. Another local process cannot guess it.
  * The API exposes only non-interactive actions (dry-run, emit-plan,
    fleet-status). Deploy and uninstall need fleet credentials typed at a
    terminal, so they are not reachable from the browser.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(DIR))

import web_api  # noqa: E402  (path set above so the import resolves)

# main.sh forwards the "--ui-" prefixed forms so its own flag namespace cannot
# collide with the server's. Translate them back before parsing.
UI_FLAG_ALIASES = {
    "--ui-host": "--host",
    "--ui-port": "--port",
    "--ui-html": "--html",
    "--ui-no-open": "--no-open",
}


def normalize_ui_flags(argv: list[str] | None) -> list[str]:
    """Rewrite --ui-<name> into --<name>, preserving order and unknown flags."""
    if argv is None:
        argv = sys.argv[1:]
    return [UI_FLAG_ALIASES.get(a, a) for a in argv]


EPILOG = """\
examples:
  python3 app.py                  serve the UI and open it in a browser
  python3 app.py --no-open        serve only; the URL is printed at startup
  python3 app.py --port 9000      pin a port instead of taking a free one
  python3 app.py --html FILE      serve a different UI file
"""


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="app.py",
        description="Serve the Remote Agent Bootstrap operator UI.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=EPILOG,
    )
    ap.add_argument("--host", default="127.0.0.1",
                    help="bind address (default: 127.0.0.1, loopback only)")
    ap.add_argument("--port", type=int, default=0,
                    help="TCP port; 0 (default) picks a free one")
    ap.add_argument("--html", default="",
                    help="UI file to serve (default: ui/index.html)")
    ap.add_argument("--no-open", action="store_true",
                    help="do not open a browser")
    ap.add_argument("--print-url", action="store_true",
                    help="print the URL and exit without serving")
    args = ap.parse_args(normalize_ui_flags(argv))

    html = args.html or str(DIR / "ui" / "index.html")
    if not Path(html).exists():
        print(f"[!] UI file not found: {html}", file=sys.stderr)
        return 1

    if args.print_url:
        # The token is generated per process, so this is only useful together
        # with the server in the same run; kept for symmetry and debugging.
        print(f"http://{args.host}:{args.port}/?token={web_api.TOKEN}")
        return 0

    try:
        return web_api.serve(
            host=args.host,
            port=args.port,
            html_path=html,
            open_browser=not args.no_open,
        )
    except OSError as exc:
        if getattr(exc, "errno", None) == 98:  # EADDRINUSE
            print(f"[!] Port {args.port} is already in use. Try: python3 app.py", file=sys.stderr)
        else:
            print(f"[!] Could not start the server: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
