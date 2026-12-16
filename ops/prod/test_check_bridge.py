"""ops/prod/check-bridge.py: after a switch, do the home page's searches reach the release that is now live? (GetFoolish/dazl-qa#49)

The home page's search goes browser -> bridge (dazl-next-compat, 127.0.0.1:3110) -> this app on loopback. The bridge had one app port fixed in its
unit file, so after every deploy it kept sending searches to the PREVIOUS release, which the deploy leaves running as the rollback target. The
bridge now reads the live port from Caddy's file for every request and answers GET /live-app with the port and commit it reaches; this check
asks it and fails unless that is the commit (and port) just made live. A stand-in bridge on localhost; nothing leaves the machine.
"""
import json
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHECK = HERE / 'check-bridge.py'
LIVE, PREV = 'b' * 40, 'a' * 40


class Bridge:
    def __init__(self, case):
        self.answer, self.hosts, self.paths = (200, {'port': 3105, 'commit': LIVE}), [], []
        bridge = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                bridge.hosts.append(self.headers['Host']); bridge.paths.append(self.path)
                status, row = bridge.answer
                raw = row if isinstance(row, bytes) else json.dumps(row).encode()
                self.send_response(status); self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw))); self.end_headers(); self.wfile.write(raw)

        self.server = HTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_port}'
        t = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.02}, daemon=True); t.start()
        case.addCleanup(lambda: (self.server.shutdown(), t.join(2), self.server.server_close()))


def check(*args):
    return subprocess.run([sys.executable, '-I', str(CHECK), *args], capture_output=True, text=True, timeout=60,
                          env={'PATH': '/usr/bin:/bin', 'BRIDGE_CHECK_TRIES': '2', 'BRIDGE_CHECK_WAIT_S': '0.05'})


class CheckBridge(unittest.TestCase):
    def setUp(self):
        self.bridge = Bridge(self)

    def test_a_bridge_that_reaches_the_live_commit_passes(self):
        r = check(self.bridge.url, LIVE, '3105')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn(f'bridge ok: home-page searches reach {LIVE} on :3105', r.stdout)
        self.assertEqual(self.bridge.paths, ['/live-app'])
        self.assertEqual(self.bridge.hosts, [self.bridge.url[len('http://'):]], 'the bridge answers only its own loopback name')

    def test_a_bridge_still_on_the_previous_release_fails(self):
        # the fault of #49: Caddy serves the new release on :3105, the bridge still sends searches to :3104
        self.bridge.answer = (200, {'port': 3104, 'commit': PREV})
        r = check(self.bridge.url, LIVE, '3105')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(f'home-page searches reach {PREV} on :3104, not the live release {LIVE} on :3105', r.stdout)
        self.assertEqual(len(self.bridge.paths), 2, 'asked again before failing')

    def test_the_right_commit_on_the_wrong_port_fails(self):
        self.bridge.answer = (200, {'port': 3104, 'commit': LIVE})
        r = check(self.bridge.url, LIVE, '3105')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)

    def test_the_port_is_optional(self):
        self.assertEqual(check(self.bridge.url, LIVE).returncode, 0)
        self.assertEqual(check(self.bridge.url, PREV).returncode, 1)

    def test_a_bridge_that_reaches_nothing_fails_with_its_reason(self):
        self.bridge.answer = (503, {'error': 'live_app_unavailable', 'reason': 'cannot read /etc/caddy/Caddyfile: Permission denied'})
        r = check(self.bridge.url, LIVE, '3105')
        self.assertEqual(r.returncode, 1)
        self.assertIn('the bridge reaches no app release (503: cannot read /etc/caddy/Caddyfile: Permission denied)', r.stdout)

    def test_a_bridge_from_before_it_followed_the_live_app_fails_and_says_so(self):
        for status in (401, 404):
            self.bridge.answer = (status, {'error': 'unauthorized'})
            r = check(self.bridge.url, LIVE, '3105')
            self.assertEqual(r.returncode, 1)
            self.assertIn('has no /live-app', r.stdout)
            self.assertIn('fixed', r.stdout)

    def test_an_answer_that_is_not_the_bridges_fails(self):
        for answer in ((200, b'<html>'), (200, ['x']), (200, {'port': '3105', 'commit': LIVE}), (200, {'port': 3105}),
                       (200, {'port': 3105, 'commit': LIVE[:8]}), (200, {'port': True, 'commit': LIVE})):
            self.bridge.answer = answer
            r = check(self.bridge.url, LIVE, '3105')
            self.assertEqual(r.returncode, 1, answer)
            self.assertIn('bridge check FAILED', r.stdout)

    def test_no_bridge_at_all_fails(self):
        self.bridge.server.shutdown(); self.bridge.server.server_close()
        r = check(self.bridge.url, LIVE, '3105')
        self.assertEqual(r.returncode, 1)
        self.assertIn('nothing answers', r.stdout)

    def test_show_reports_and_decides_nothing(self):
        r = check(self.bridge.url, '--show')
        self.assertEqual((r.returncode, r.stdout.strip()), (0, f'reaches {LIVE} on :3105'))
        self.bridge.answer = (503, {'error': 'live_app_unavailable', 'reason': 'no file'})
        r = check(self.bridge.url, '--show')
        self.assertEqual(r.returncode, 0); self.assertIn('reaches no app release (503: no file)', r.stdout)

    def test_bad_usage(self):
        for args in ((), (self.bridge.url,), (self.bridge.url, 'abc'), (self.bridge.url, LIVE, 'x'), ('ftp://x', LIVE),
                     ('https://dazl.ai', LIVE), ('http://example.com:3110', LIVE),
                     ('http://localhost:3110', LIVE)):   # the bridge answers only the name 127.0.0.1:<port>
            self.assertEqual(check(*args).returncode, 2, args)
        self.assertEqual(self.bridge.paths, [])


if __name__ == '__main__':
    unittest.main()
