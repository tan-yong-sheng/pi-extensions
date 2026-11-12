#!/usr/bin/env python3
"""Tests for the web UI launcher and its API.

Run:
    python3 -m unittest discover -s remote-agent-bootstrap -p 'test_*.py'
    python3 remote-agent-bootstrap/test_web_ui.py

Stdlib unittest only; the toolkit has no third-party test dependency.
"""

from __future__ import annotations

import json
import re
import sys
import unittest
import urllib.error
import urllib.request
from pathlib import Path

DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(DIR))

import app  # noqa: E402
import web_api  # noqa: E402


class TestActionAllowlist(unittest.TestCase):
    """The API must expose only non-interactive actions."""

    def test_exposed_actions_are_read_only_or_plan_writes(self):
        self.assertEqual(
            sorted(web_api.ACTIONS), ["dry-run", "emit-plan", "fleet-status"]
        )

    def test_deploy_and_uninstall_are_not_reachable(self):
        """deploy/uninstall prompt for fleet credentials at a terminal.

        The API runs main.sh with no TTY, so they would block on stdin, and a
        browser must never hold the gateway key or Tailscale auth key.
        """
        self.assertNotIn("deploy", web_api.ACTIONS)
        self.assertNotIn("uninstall", web_api.ACTIONS)

    def test_every_action_maps_to_a_real_main_sh_flag(self):
        for action, argv in web_api.ACTIONS.items():
            self.assertTrue(argv, f"{action} maps to no flag")
            for flag in argv:
                self.assertTrue(flag.startswith("--"), f"{action}: {flag}")


class TestFlagNormalization(unittest.TestCase):
    """main.sh forwards --ui-* forms; app.py translates them back."""

    def test_prefixed_flags_translate(self):
        self.assertEqual(
            app.normalize_ui_flags(["--ui-port", "9000"]),
            ["--port", "9000"],
        )

    def test_unknown_flags_pass_through_untouched(self):
        self.assertEqual(app.normalize_ui_flags(["--other", "-x"]), ["--other", "-x"])

    def test_no_open_translates(self):
        self.assertEqual(app.normalize_ui_flags(["--ui-no-open"]), ["--no-open"])

    def test_order_is_preserved(self):
        argv = ["--ui-html", "a.html", "--ui-no-open", "--ui-port", "1"]
        self.assertEqual(
            app.normalize_ui_flags(argv),
            ["--html", "a.html", "--no-open", "--port", "1"],
        )


class TestArgParsing(unittest.TestCase):
    def test_help_exits_cleanly(self):
        with self.assertRaises(SystemExit) as ctx:
            app.main(["--help"])
        self.assertEqual(ctx.exception.code, 0)

    def test_missing_ui_file_is_reported(self):
        rc = app.main(["--html", "/nonexistent/does-not-exist.html"])
        self.assertEqual(rc, 1)


class TestServerBehaviour(unittest.TestCase):
    """End-to-end checks against a real server on a free port."""

    @classmethod
    def setUpClass(cls):
        import threading

        cls.httpd = None
        from http.server import ThreadingHTTPServer

        # Bind an ephemeral port on loopback.
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), web_api.Handler)
        cls.port = cls.httpd.server_address[1]
        cls.token = web_api.TOKEN
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        if cls.httpd:
            cls.httpd.shutdown()
            cls.httpd.server_close()

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def test_state_requires_a_token(self):
        """/api/state used to be open and leaked the token in its body.

        The token is the only thing standing between a local process and the
        fleet actions, so the endpoint that would hand it out must be gated.
        """
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.url("/api/state"), timeout=5)
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()

    def test_state_does_not_return_the_token(self):
        with urllib.request.urlopen(
            self.url(f"/api/state?token={self.token}"), timeout=5
        ) as r:
            data = json.loads(r.read())
        self.assertNotIn("token", data)
        self.assertIn("actions", data)
        self.assertIn("targets", data)
        self.assertIn("fleet-status", data["actions"])

    def test_state_payload_never_leaks_the_token(self):
        """The token must not appear anywhere in the state body."""
        with urllib.request.urlopen(
            self.url(f"/api/state?token={self.token}"), timeout=5
        ) as r:
            raw = r.read().decode()
        self.assertNotIn(web_api.TOKEN, raw)

    def test_non_loopback_bind_is_refused(self):
        """The console holds fleet detail; it must never bind beyond loopback."""
        rc = web_api.serve(host="0.0.0.0", port=0, banner=False)
        self.assertEqual(rc, 1)

    def test_loopback_hosts_are_recognised(self):
        for host in ("127.0.0.1", "localhost", "::1"):
            self.assertTrue(web_api.is_loopback(host), host)

    def test_routable_hosts_are_rejected(self):
        for host in ("0.0.0.0", "::", "192.168.1.10", "10.0.0.5", "example.com"):
            self.assertFalse(web_api.is_loopback(host), host)

    def test_action_without_token_is_forbidden(self):
        req = urllib.request.Request(
            self.url("/api/action"),
            data=json.dumps({"action": "emit-plan"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()

    def test_deploy_is_rejected(self):
        req = urllib.request.Request(
            self.url(f"/api/action?token={self.token}"),
            data=json.dumps({"action": "deploy"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

    def test_unknown_action_is_rejected(self):
        req = urllib.request.Request(
            self.url(f"/api/action?token={self.token}"),
            data=json.dumps({"action": "rm-rf"}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

    def test_malformed_json_is_rejected(self):
        req = urllib.request.Request(
            self.url(f"/api/action?token={self.token}"),
            data=b"{not json",
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        ctx.exception.close()

    def test_unknown_path_is_404(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.url("/api/nope"), timeout=5)
        self.assertEqual(ctx.exception.code, 404)
        ctx.exception.close()

    def test_fleet_requires_a_token(self):
        """Fleet status names the operator's hosts, so it is gated."""
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(self.url("/api/fleet"), timeout=5)
        self.assertEqual(ctx.exception.code, 403)
        ctx.exception.close()

    def test_fleet_returns_measured_targets(self):
        with urllib.request.urlopen(
            self.url(f"/api/fleet?token={self.token}"), timeout=190
        ) as r:
            data = json.loads(r.read())
        self.assertIn("targets", data)
        for t in data["targets"]:
            self.assertIn("host", t)
            self.assertIsInstance(t["reachable"], bool)
            for field in ("os", "arch", "tailscale", "t3", "magpie"):
                self.assertIn(field, t)
                # null means "not measured". A reachable host can still have
                # null fields when a later probe fails, so null is allowed
                # either way; what must never happen is a non-string value.
                self.assertTrue(
                    t[field] is None or isinstance(t[field], str),
                    f"{field} must be a string or null",
                )
                if not t["reachable"]:
                    self.assertIsNone(t[field])


class TestUiAsset(unittest.TestCase):
    """The bundled UI must be driven by real data, never by mock data."""

    def test_ui_file_exists(self):
        self.assertTrue((DIR / "ui" / "index.html").exists())

    def test_ui_has_no_live_hostnames_or_ips(self):
        text = (DIR / "ui" / "index.html").read_text()
        for leak in ("dan-tyongsheng", "agent-eu-01", "100.82.11."):
            self.assertNotIn(leak, text, f"{leak} must not appear in the committed UI")

    def test_ui_contains_no_mock_fleet(self):
        """No invented hosts, addresses, or per-host state may ship.

        The console renders only what main.sh measures, so any host list baked
        into the HTML would be fiction the operator could mistake for reality.
        """
        text = (DIR / "ui" / "index.html").read_text()
        for leak in (
            "dev-vm-01",
            "staging-eu-01",
            "testing-us-01",
            "prod-worker-01",
            "100.64.0.",
            "100.82.11.",
            "Development (Primary)",
            "Production Worker",
            "24ms",
            "v0.4.2",
        ):
            self.assertNotIn(leak, text, f"mock data {leak!r} must not ship in the UI")

    def test_ui_has_no_hardcoded_fleet_array(self):
        """The fleet must be fetched, not embedded."""
        text = (DIR / "ui" / "index.html").read_text()
        self.assertIsNone(
            re.search(r"(let|const)\s+FLEET\s*=", text),
            "the UI must not define a fleet array; it loads /api/fleet",
        )

    def test_ui_fetches_the_real_fleet_endpoint(self):
        text = (DIR / "ui" / "index.html").read_text()
        self.assertIn("/api/fleet", text)

    def test_ui_has_no_simulated_progress_or_qr(self):
        """The removed screens were pure simulation; none may come back."""
        text = (DIR / "ui" / "index.html").read_text()
        for gone in ("startBatchDeploySimulation", "doBatchWipe", "T3_FLEET_DATA"):
            self.assertNotIn(gone, text, f"simulation {gone!r} must not ship")


class TestMainShFleetStatus(unittest.TestCase):
    """main.sh --fleet-status must emit valid JSON with real fields."""

    def test_fleet_status_flag_is_accepted(self):
        import subprocess

        proc = subprocess.run(
            ["bash", str(DIR / "main.sh"), "--fleet-status"],
            cwd=str(DIR),
            capture_output=True,
            text=True,
            timeout=300,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertIn("targets", payload)
        for t in payload["targets"]:
            self.assertIsInstance(t["reachable"], bool)
            for field in ("os", "arch", "tailscale", "t3", "magpie"):
                self.assertIn(field, t)
                # "null" as a string would make the type depend on the host.
                self.assertNotEqual(t[field], "null")


if __name__ == "__main__":
    unittest.main(verbosity=2)
