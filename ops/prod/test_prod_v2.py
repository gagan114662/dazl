"""The production deploy scripts that RUN ON THE BOX (ops/prod/deploy-prod.sh v2, run-release.sh, pull-release.sh, check-pages.py), #1140 / #1116.

These files are copies of what is installed in /usr/local/lib/dazl-prod/ on the box, taken byte for byte, so that the
installed code is a reviewed file in this repository and a future install is a reviewed diff. This file checks:
- the repo copies are the pinned box copies (change one on purpose: review it, then update the pin here);
- none of them builds or installs anything (NEVER-AGAIN #1);
- ops/prod/check-installed.sh fails when an installed file differs from the repo's, or is missing;
- the refusals v2 makes BEFORE it changes anything, run for real in a sandbox with stand-ins for the host.

WHAT THIS CANNOT RUN, plainly: v2's happy path (blue/green switch). It needs the real host: systemd units, `ss`, /proc
cgroups, Caddy, and its guard that reads the REAL /etc/caddy/Caddyfile (stop_port refuses, by design, when it cannot read it).
An unprivileged sandbox has none of that and the script's bytes must stay as the box has them, so those steps are not
exercised here. The old v1 driver still exercises pull-release.sh end to end (test_prod_prebuilt.py).
"""
import getpass
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_prod_prebuilt import STUBS as V1_STUBS  # noqa: E402  (curl, git and ss stand-ins; imported by name only)

# The only files installed on the box by hand, by the name they have there. Every other script travels with the release it
# deploys (ops/release/installer.sh), so a change to one of these two is a reinstall, and these pins are how a reviewer sees it.
INSTALLER = HERE.parent / 'release' / 'installer.sh'   # installed as /usr/local/lib/dazl-prod/deploy-prod.sh
SOURCE = {'deploy-prod.sh': INSTALLER, 'run-release.sh': HERE / 'run-release.sh'}
PINNED = {
    'deploy-prod.sh': 'edbdd3426eae913255cdf13ccbbe2c0657b83f762edbbed2944e3e5bdc1642a0',
    'run-release.sh': 'c3868ee13a717e7598b343fe9257775b58ace6ebd798bc0cb017c901ef14b8aa',
}
# The scripts a release brings (ops/prod, with the two shared helpers one folder up): the sandbox lays them out like a release.
BUNDLE = ('deploy-prod.sh', 'pull-release.sh', 'run-release.sh', 'check-pages.py', 'check-hydration.mjs', 'check-bridge.py')
SHARED = ('health-smoke.mjs', 'carry-static.sh', 'publish-static.py')
A = 'a' * 40
BUILD_RE = re.compile(r'next build|npm ci\b|npm install|npm run build|\byarn\b|\bpnpm\b|\btsc\b')


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class ThreadpoolIsSetBeforeStart(unittest.TestCase):
    # #1463: the libuv pool size is read once when the process starts; it must be exported before `exec next start`.
    def test_run_release_exports_the_pool_size_before_exec(self):
        lines = (HERE / 'run-release.sh').read_text().splitlines()
        at = [i for i, l in enumerate(lines) if l.strip().startswith('export UV_THREADPOOL_SIZE=')]
        ex = [i for i, l in enumerate(lines) if l.strip().startswith('exec ')]
        self.assertEqual(len(at), 1, 'run-release.sh exports UV_THREADPOOL_SIZE exactly once')
        self.assertIn('${UV_THREADPOOL_SIZE:-32}', lines[at[0]])
        self.assertTrue(ex and at[0] < ex[-1], 'set before the exec of next start')

    def test_the_started_process_sees_it(self):
        with tempfile.TemporaryDirectory() as t:
            rel = Path(t) / 'dazl-0123abcd-prod'
            (rel / 'web/node_modules/.bin').mkdir(parents=True)
            (rel / '.release.env').write_text('')
            nxt = rel / 'web/node_modules/.bin/next'
            nxt.write_text('#!/usr/bin/env bash\necho "POOL=$UV_THREADPOOL_SIZE"\n'); nxt.chmod(0o755)
            env = {k: v for k, v in os.environ.items() if k != 'UV_THREADPOOL_SIZE'}
            env['DAZL_RELEASE'] = str(rel)
            r = subprocess.run(['bash', str(HERE / 'run-release.sh'), '3105'], env=env, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('POOL=32', r.stdout)

    # Intent (review): a port file that names a release's runner must never be served by the installed copy instead.
    def run_entry(self, runner):
        env = {k: v for k, v in os.environ.items() if k != 'DAZL_RUNNER'}
        env.update(DAZL_RUNNER=runner, DAZL_RELEASE='/nowhere/dazl-0123abcd-prod')
        return subprocess.run(['bash', str(HERE / 'run-release.sh'), '3105'], env=env, capture_output=True, text=True)

    def test_a_named_runner_that_is_missing_or_not_a_release_runner_is_refused(self):
        with tempfile.TemporaryDirectory() as t:
            gone = f'{t}/{"a" * 40}/ops/prod/run-release.sh'
            for bad in (gone, '/bin/true', f'{t}/not-a-sha/ops/prod/run-release.sh'):
                r = self.run_entry(bad)
                self.assertEqual(r.returncode, 2, bad)
                self.assertIn("is not an unpacked release's run-release.sh", r.stderr)

    def test_the_unit_entry_point_hands_over_to_the_release_runner_it_names(self):
        with tempfile.TemporaryDirectory() as t:
            runner = Path(t) / ('b' * 40) / 'ops/prod/run-release.sh'
            runner.parent.mkdir(parents=True)
            runner.write_text('#!/usr/bin/env bash\necho "RELEASE RUNNER got $1 runner=${DAZL_RUNNER:-unset}"\n')
            r = self.run_entry(str(runner))
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('RELEASE RUNNER got 3105 runner=unset', r.stdout)


class RepoCopiesAreTheBoxCopies(unittest.TestCase):
    def test_each_file_is_the_pinned_box_copy(self):
        for name, want in PINNED.items():
            self.assertEqual(sha(SOURCE[name]), want,
                             f'{SOURCE[name].relative_to(HERE.parent.parent)} is not the file installed on the box. If this change is on purpose, review it as '
                             f'a diff, install it by hand, and update PINNED (docs/NEVER-AGAIN.md #2)')

    def test_the_scripts_are_executable_and_parse(self):
        for path in [HERE / n for n in BUNDLE] + [INSTALLER]:
            name = path.name
            self.assertTrue(os.access(path, os.X_OK), name)
            parse = [sys.executable, '-m', 'py_compile'] if name.endswith('.py') else ['node', '--check'] if name.endswith('.mjs') else ['bash', '-n']   # check-pages.py is Python, check-hydration.mjs JavaScript
            self.assertEqual(subprocess.run([*parse, str(path)], capture_output=True, text=True).returncode, 0, name)

    def test_the_new_release_is_checked_for_hydration_before_and_after_the_switch(self):
        # #1116 (headless hydration check): statically, as above. The local smoke stops the spare and refuses to switch, and the public smoke after
        # the switch rolls back, when check-hydration.mjs fails; it runs as the app user, fatal by default, never with the proof-only block.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('HYD=$HERE/check-hydration.mjs', src)
        self.assertIn('for f in "$SELF" "$PULL" "$RUNNER" "$PAGES" "$HYD" "$BRIDGE" "$VERDICT" "$CARRY" "$PUBLISH"; do', src)
        fn = src[src.index('hydration_check() {'):]
        fn = fn[:fn.index('\n}\n')]
        self.assertIn('as_app timeout -k 5 120 env -u HYDRATION_CHECK_BLOCK', fn)
        self.assertIn('8>&-', fn)
        self.assertIn('[ "${PROD_HYDRATION_CHECK:-fatal}" = warn ]', fn)
        local = src[src.index('# --- 7. local smoke on the spare'):src.index('# --- 8+9.')]
        self.assertIn('hydration_check "http://127.0.0.1:$NEW" || { stop_port "$NEW"', local)
        self.assertIn('NOT switching', local[local.index('hydration_check "http://127.0.0.1:$NEW"'):])
        self.assertIn('hydration_check "$PUBLIC_URL" 2 || fail_back', src)
        # a rollback is never refused for it
        for line in [l for l in src.splitlines() if 'hydration_check "' in l]:
            self.assertNotIn('PREV_SHA', line); self.assertNotIn('OLD_SHA', line)

    def test_the_switch_is_verified_through_the_home_pages_bridge(self):
        # GetFoolish/dazl-qa#49: the home page's bridge sent searches to the previous release after every deploy. Statically, as above (the
        # happy path cannot run in this sandbox; check-bridge.py itself is exercised in test_check_bridge.py). After the switch the deploy asks
        # the bridge which commit and port a search reaches, and a wrong answer switches back like a failed public smoke.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('BRIDGE=$HERE/check-bridge.py', src)
        self.assertIn('BRIDGE_URL=${PROD_BRIDGE_URL:-http://127.0.0.1:3110}', src)
        fn = src[src.index('bridge_check() {'):]
        fn = fn[:fn.index('\n}\n')]
        self.assertIn('python3 -I "$BRIDGE" "$BRIDGE_URL" "$1" "$2"', fn)
        self.assertIn('[ "${PROD_BRIDGE_CHECK-fatal}" = warn ]', fn)
        after = src[src.index('# --- 8+9.'):src.index('# --- 10.')]
        # twice, like the public smoke: right after the switch and again after the stability window; each failure is the auto-rollback
        self.assertEqual(after.count('bridge_check "$SHA" "$NEW" || fail_back "home-page searches do not reach'), 2)
        self.assertLess(after.index('switch_caddy "$NEW"'), after.index('bridge_check "$SHA" "$NEW"'))
        # the auto-rollback says whether the bridge followed it back, and never fails for it
        back = src[src.index('fail_back() {'):src.index('switch_caddy "$NEW" ||')]
        self.assertIn('bridge_check "$OLD_SHA" "$LIVE" || log "CRITICAL:', back)
        # --rollback: an emergency rollback is never undone or refused for the bridge. It is recorded and reported as done FIRST
        # ("ROLLED BACK: ..."), then the bridge is asked; a wrong answer ends the run with its own exit status, 3, which the header
        # documents: not 1, which means the rollback itself failed or was refused.
        rb = src[src.index('  --rollback)'):src.index('\nesac\n')]
        done, asked = rb.index('log "ROLLED BACK: dazl.ai now $PREV_SHA on :$PREV_PORT;'), rb.index('bridge_check "$PREV_SHA" "$PREV_PORT"')
        self.assertLess(rb.index('write_state "$cur" "$NEW_SHA" "$PREV_SHA" "$PREV_PORT"'), done)
        self.assertLess(done, asked)
        tail = rb[asked:]
        self.assertIn('bridge_check "$PREV_SHA" "$PREV_PORT" || { log "THE ROLLBACK SUCCEEDED AND STANDS', tail)
        self.assertIn('exit 3; }', tail)
        self.assertNotIn('die ', tail); self.assertNotIn('switch_caddy', tail)
        self.assertTrue(tail.rstrip().endswith('exit 0 ;;'))
        head = src[:src.index('set -euo pipefail')]
        self.assertRegex(head, r'# Exit status: 0 .*\| 1 .*\| 3 ')
        self.assertIn('the rollback SUCCEEDED and stands', head)
        # --status shows it and decides nothing
        st = src[src.index('status() {'):src.index('[ "${1:-}" = --status ]')]
        self.assertIn('python3 -I "$BRIDGE" "$BRIDGE_URL" --show', st)

    def test_switch_refuses_file_failures_before_reload(self):
        # #2253: callers test switch_caddy with || or !, which suppresses bash errexit inside it.
        src = (HERE / 'deploy-prod.sh').read_text()
        switch = src[src.index('caddy_port_of() {'):src.index('port_pids() {')]
        script = r'''
set -euo pipefail
CADDY=$1
CADDY_SITE=fixture.test
CADDY_RELOAD=reload
fault=$2
log() { echo "$*"; }
cp() { [ "$fault" != backup ] && command cp "$@"; }
chown() { [ "$fault" != owner ]; }
chmod() { [ "$fault" != mode ]; }
mv() { [ "$fault" != replace ] && command mv "$@"; }
xargs() { [ "$fault" != prune ] || return 123; command xargs "$@"; }
caddy() { return 0; }
reload() { echo reload >> "$CADDY.calls"; }
'''
        original = 'fixture.test {\n  reverse_proxy localhost:3104\n}\n'
        for fault in ('backup', 'owner', 'mode', 'replace', 'prune', 'none'):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as d:
                path = Path(d) / 'Caddyfile'
                path.write_text(original)
                run = subprocess.run(['bash', '-c', script + switch + '\nswitch_caddy 3105 || exit 41',
                                      'test', str(path), fault], capture_output=True, text=True, timeout=15)
                # Once Caddy has switched, failing to remove old backups must not skip public smoke.
                ok = fault in ('prune', 'none')
                self.assertEqual(run.returncode, 0 if ok else 41, run.stderr)
                self.assertEqual('could not prune old Caddy backups' in run.stdout, fault == 'prune')
                self.assertEqual(path.read_text(), original.replace('3104', '3105') if ok else original)
                self.assertEqual(Path(str(path) + '.calls').exists(), ok)
                self.assertFalse(Path(str(path) + '.next').exists())

    def test_unverified_caddy_restore_keeps_both_releases_running(self):
        src = (HERE / 'deploy-prod.sh').read_text()
        switch = src[src.index('caddy_port_of() {'):src.index('port_pids() {')]
        promote = 'ENABLE_AT_BOOT=0\n' + src[src.index('boot_state() {'):src.index('# public smoke:')]
        promote += src[src.index('switch_caddy "$NEW" ||'):src.index('TSW=$(date')]
        script = r'''
set -euo pipefail
CADDY=$1
CADDY_SITE=fixture.test
CADDY_RELOAD=reload
LIVE=3104
NEW=3105
fault=$2
log() { echo "$*"; }
die() { log "$*"; exit 1; }
stop_port() { echo "stop:$1"; }
cp() {
  if [[ "$fault" = restore && "$2" == "$CADDY".bak-* ]]; then return 1; fi
  command cp "$@"
}
mv() {
  if [ "$fault" = replace-backup ] && [ -f "$CADDY.calls" ]; then return 1; fi
  command mv "$@"
}
chown() { :; }
chmod() { :; }
caddy() { :; }
reload() {
  echo reload >> "$CADDY.calls"
  [ "$fault" != reload ] && [ "$(live_port)" = "$LIVE" ]
}
'''
        original = 'fixture.test {\n  reverse_proxy localhost:3104\n}\n'
        for fault in ('restore', 'replace-backup', 'reload', 'recovered'):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as d:
                path = Path(d) / 'Caddyfile'
                path.write_text(original)
                run = subprocess.run(['bash', '-c', script + switch + '\n' + promote,
                                      'test', str(path), fault], capture_output=True, text=True, timeout=15)
                self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
                self.assertEqual('stop:3105' in run.stdout, fault == 'recovered', run.stdout)
                self.assertEqual('previous config restored' in run.stdout, fault == 'recovered', run.stdout)
                self.assertEqual(len(Path(str(path) + '.calls').read_text().splitlines()), 1 if fault in ('restore', 'replace-backup') else 2)
                self.assertEqual(path.read_text(), original.replace('3104', '3105') if fault in ('restore', 'replace-backup') else original)
                self.assertFalse(Path(str(path) + '.next').exists())

    def test_auto_rollback_only_switches_to_the_healthy_previous_instance(self):
        src = (HERE / 'deploy-prod.sh').read_text()
        fail_back = 'ENABLE_AT_BOOT=0\n' + src[src.index('boot_state() {'):src.index('# public smoke:')]
        fail_back += src[src.index('fail_back() {'):src.index('switch_caddy "$NEW" ||')]
        script = r'''
set -euo pipefail
LIVE=3104
NEW=3105
OLD_SHA=$1
OLD_INST=previous-instance
SHA=$2
log() { echo "$*"; }
die() { log "$*"; exit 1; }
health() {
  [ "$1 $2" = "http://127.0.0.1:3104 ready" ] || return 1
  printf '%s\n' "$HEALTH"
}
write_state() { echo "state:$1:$2:$3:$4"; }
switch_caddy() { echo "switch:$1"; [ "$SWITCH_OK" = 1 ]; }
public_smoke() { echo "smoke:$1:$2"; [ "$PUBLIC_READY" = 1 ]; }
bridge_check() { echo "bridge:$1:$2"; }
stop_port() { echo "stop:$1"; }
'''
        for old_sha, response in (('', f'{A} previous-instance'), (A, '- -'),
                                  (A, f'{"c" * 40} previous-instance'),
                                  (A, f'{A} -')):
            with self.subTest(old_sha=old_sha, response=response):
                result = subprocess.run(['bash', '-c', script + fail_back + '\nfail_back "public smoke failed"',
                                         'test', old_sha, 'b' * 40],
                                        env={'PATH': os.environ['PATH'], 'HEALTH': response, 'SWITCH_OK': '1',
                                             'PUBLIC_READY': '1'},
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertNotIn('switch:', result.stdout)
                self.assertNotIn('stop:', result.stdout)
                self.assertIn('rollback target', result.stdout)
                self.assertNotIn('was rolled back', result.stdout)
                if old_sha:
                    self.assertIn(f'state:3104:{old_sha}:{"b" * 40}:3105', result.stdout)
                else:
                    self.assertNotIn('state:', result.stdout)
        for switch_ok, public_ready, instance in (('0', '1', 'previous-instance'),
                                                   ('1', '0', 'previous-instance'),
                                                   ('1', '1', 'previous-instance'),
                                                   ('1', '1', 'restarted-instance')):
            with self.subTest(switch_ok=switch_ok, public_ready=public_ready, instance=instance):
                result = subprocess.run(['bash', '-c', script + fail_back + '\nfail_back "public smoke failed"',
                                         'test', A, 'b' * 40],
                                        env={'PATH': os.environ['PATH'], 'HEALTH': f'{A} {instance}',
                                             'SWITCH_OK': switch_ok, 'PUBLIC_READY': public_ready},
                                        capture_output=True, text=True, timeout=30)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn('switch:3104', result.stdout)
                self.assertEqual(f'smoke:{A}:{instance}' in result.stdout, switch_ok == '1')
                if switch_ok == public_ready == '1':
                    self.assertIn(f'bridge:{A}:3104', result.stdout)
                    self.assertIn('stop:3105', result.stdout)
                    self.assertIn('was rolled back', result.stdout)
                else:
                    self.assertNotIn('bridge:', result.stdout)
                    self.assertNotIn('stop:', result.stdout)
                    self.assertNotIn('was rolled back', result.stdout)

    def test_spare_startup_and_public_smoke_require_healthy_matching_release(self):
        src = (HERE / 'deploy-prod.sh').read_text()
        health = src[src.index('health() {'):src.index('health_sha()')]
        smoke_start = src.index('public_smoke() {')
        smoke = src[smoke_start:src.index('\n}\n', smoke_start) + 3]
        startup = src[src.index('# --- 6. start the supervised unit'):src.index('# --- 7. local smoke on the spare')]
        switch_start = src.index('switch_caddy "$NEW" ||')
        switch = src[switch_start:src.index('TSW=$(date', switch_start)]
        stubs = r'''
set -euo pipefail
PORTCONF=$1
DIR=/fixture-release
NEW=3105
LIVE=3104
SHA=$2
VERDICT=$3
RUNNER=/fixture-release/run-release.sh
PUBLIC_URL=https://fixture.invalid
SMOKE_PATHS="/ /pricing"
PROD_HEALTH_TRIES=1
T0=0
curl() {
  case "${!#}" in
    "http://127.0.0.1:$NEW/api/health"|"$PUBLIC_URL/api/health")
      printf '%s\n%s' "$HEALTH_BODY" "$HEALTH_STATUS" ;;
    *) return 1 ;;
  esac
}
http_code() { echo 200; }
systemctl() { echo 123; }
journalctl() { :; }
port_pids() { echo 123; }
unit_of() { echo "dazl-prod@$NEW.service"; }
log() { echo "$*"; }
die() { log "$*"; exit 1; }
sleep() { :; }
stop_port() { echo "stop:$1"; }
switch_caddy() { echo "switch:$1"; }
'''
        with tempfile.TemporaryDirectory() as portconf:
            for status, ok in ((503, False), (200, False), (503, True), (200, True)):
                env = {'PATH': os.environ['PATH'], 'HEALTH_STATUS': str(status),
                       'HEALTH_BODY': json.dumps({'ok': ok, 'commit': A, 'instance': 'expected'})}
                ready = status == 200 and ok
                for phase, code in (('startup', startup + switch),
                                    ('public smoke', smoke + '\npublic_smoke "$SHA" expected')):
                    with self.subTest(status=status, ok=ok, phase=phase):
                        result = subprocess.run(['bash', '-c', stubs + health + code, 'test', portconf, A, str(HERE.parent / 'health-smoke.mjs')],
                                                env=env, capture_output=True, text=True, timeout=30)
                        self.assertEqual(result.returncode, 0 if ready else 1, result.stdout + result.stderr)
                        if phase == 'startup':
                            self.assertEqual('switch:3105' in result.stdout, ready, result.stdout)
                            self.assertEqual('stop:3105' in result.stdout, not ready, result.stdout)
                        else:
                            self.assertEqual('public smoke ok:' in result.stdout, ready, result.stdout)

    def test_a_box_with_no_home_page_bridge_is_not_asked_and_an_installed_one_still_is(self):
        # Dec 2026: dazl.ai/ is this app's own page now, and the box may have no dazl-next-compat at all: every deploy then failed the bridge
        # check and rolled itself back. The check passes ONLY when systemd has never heard of the unit AND nothing listens on the bridge's port;
        # a stopped, failed or masked unit, or anything on the port, is still asked and still fatal. The two functions are run for real here,
        # with systemctl, ss and the bridge script replaced by stubs.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('BRIDGE_UNIT=${PROD_BRIDGE_UNIT:-dazl-next-compat.service}', src)
        def fn(name):
            body = src[src.index(f'{name}() {{'):]
            return body[:body.index('\n}\n') + 3]
        lib = fn('bridge_absent') + fn('bridge_check')
        with tempfile.TemporaryDirectory() as d:
            bin_ = Path(d)
            (bin_ / 'systemctl').write_text('#!/bin/sh\necho "$LOADSTATE"\n')
            (bin_ / 'ss').write_text('#!/bin/sh\n[ -n "$LISTEN" ] && echo "LISTEN 0 511 127.0.0.1:3110 0.0.0.0:*"\nexit "${SS_RC:-0}"\n')
            (bin_ / 'python3').write_text('#!/bin/sh\necho asked >> "$ASKED"\nexit "$BRIDGE_RC"\n')
            for f in ('systemctl', 'ss', 'python3'):
                (bin_ / f).chmod(0o755)
            asked = bin_ / 'asked'
            def run(loadstate, listen, rc, mode='fatal', ss_rc=0):
                asked.write_text('')
                script = ('log() { echo "$*"; }\nBRIDGE=/x/check-bridge.py\nBRIDGE_URL=http://127.0.0.1:3110\n'
                          'BRIDGE_UNIT=dazl-next-compat.service\n' + lib + 'bridge_check ' + A + ' 3105\n')
                env = {'PATH': f'{bin_}:/usr/bin:/bin', 'LOADSTATE': loadstate, 'LISTEN': listen, 'BRIDGE_RC': str(rc),
                       'ASKED': str(asked), 'PROD_BRIDGE_CHECK': mode, 'SS_RC': str(ss_rc)}
                r = subprocess.run(['bash', '-c', script], env=env, capture_output=True, text=True, timeout=30)
                return r.returncode, r.stdout, asked.read_text().count('asked')
            # no unit, nothing on the port: not asked, passes, and says why
            rc, out, n = run('not-found', '', 1)
            self.assertEqual((rc, n), (0, 0)); self.assertIn('NOT CHECKED: this box has no home-page bridge', out)
            # an installed unit that is down (or masked) is still asked, and a failed answer is still fatal
            for state in ('loaded', 'masked', 'error', ''):
                rc, out, n = run(state, '', 1)
                self.assertEqual((rc, n), (1, 1), state)
            # no unit, but something listens on 3110 (started by hand): still asked, still fatal
            rc, out, n = run('not-found', 'yes', 1)
            self.assertEqual((rc, n), (1, 1))
            # no unit, but ss itself failed: it cannot say the port is free, so the bridge is still asked (fail closed)
            rc, out, n = run('not-found', '', 1, ss_rc=1)
            self.assertEqual((rc, n), (1, 1))
            # a bridge that answers with the new release passes as before
            rc, out, n = run('loaded', 'yes', 0)
            self.assertEqual((rc, n), (0, 1))
        # --status says there is none instead of reporting a bridge that did not answer
        st = src[src.index('status() {'):src.index('[ "${1:-}" = --status ]')]
        self.assertIn('if bridge_absent; then echo "home-page bridge ($BRIDGE_URL): none on this box', st)

    def test_the_bridge_check_can_be_relaxed_for_one_run_from_the_command_line(self):
        # sudo does not carry the environment, so PROD_BRIDGE_CHECK=warn could only be set by hand on the box. --bridge-check=warn
        # anywhere on the command line sets it for that run (the deploy workflow's input passes it); the default enforces.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('--bridge-check=*) PROD_BRIDGE_CHECK=${a#--bridge-check=} ;;', src)
        self.assertLess(src.index('--bridge-check=*)'), src.index('PROD_BRIDGE_CHECK must be fatal, warn or off'))
        for arg in ('--bridge-check=nope', '--bridge-check='):
            for argv in ([arg, 'a' * 40], ['a' * 40, arg], ['--rollback', arg]):
                r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), *argv], env={'PATH': os.environ['PATH']}, capture_output=True, text=True, timeout=60)
                self.assertEqual(r.returncode, 1, argv); self.assertIn('PROD_BRIDGE_CHECK must be fatal, warn or off', r.stdout + r.stderr)
        # a good value passes the setting check (the next refusal is the next check's)
        r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), '--bridge-check=warn', 'a' * 40], env={'PATH': os.environ['PATH'], 'PROD_BRIDGE_URL': 'x'},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_BRIDGE_URL must be', r.stdout + r.stderr)

    def test_the_flag_and_sha_arriving_as_one_argument_are_split(self):
        # prod-deploy #116: the deploy key's forced command handed "--bridge-check=warn <sha>" over as ONE argument, which failed the value
        # check. That shape (every word a 40-hex sha or --bridge-check=fatal|warn|off) is split; anything else is left as it came.
        sha = 'a' * 40
        def run(*argv, bridge=None):
            env = {'PATH': os.environ['PATH'], 'PROD_BRIDGE_URL': 'x', **({'PROD_BRIDGE_CHECK': bridge} if bridge else {})}
            return subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), *argv], env=env, capture_output=True, text=True, timeout=60)
        # PROD_BRIDGE_CHECK=nope in the environment fails the value check unless the flag was split out and overrode it: so these pass
        # that check only when split
        for one in (f'--bridge-check=warn {sha}', f'{sha} --bridge-check=warn', f'--bridge-check=off  {sha}', f'--bridge-check=fatal\t{sha}'):
            r = run(one, bridge='nope')
            self.assertEqual(r.returncode, 1, one); self.assertIn('PROD_BRIDGE_URL must be', r.stdout + r.stderr, one)
        for one in (f'--bridge-check=nope {sha}', f'--bridge-check=warn {sha} extra', f'--bridge-check=warn {"g" * 40}', f'--bridge-check=warn {sha[:39]}', f'--bridge-check=warn {sha}\nextra'):
            r = run(one)
            self.assertEqual(r.returncode, 1, one); self.assertIn('PROD_BRIDGE_CHECK must be fatal, warn or off', r.stdout + r.stderr, one)
        # two arguments are never re-split
        r = run(f'--bridge-check=warn {sha}', sha)
        self.assertIn('PROD_BRIDGE_CHECK must be fatal, warn or off', r.stdout + r.stderr)

    def test_the_deploy_workflow_can_ask_for_it_and_enforces_by_default(self):
        wf = (HERE.parent.parent / '.github/workflows/prod-deploy.yml').read_text()
        inputs = wf[wf.index('    inputs:'):wf.index('permissions:')]
        self.assertRegex(inputs, r"bridge_check:\n(?:.*\n)*?\s+type: choice\n(?:.*\n)*?\s+default: enforce\n\s+options: \[enforce, warn\]")
        step = wf[wf.index('- name: Deploy (box backs up DB'):wf.index('- name: Close SSH')]
        # the flag is added to the command by a fixed expression on the input's value: the input's text never reaches the shell
        self.assertIn("}}${{ inputs.bridge_check == 'warn' && ' --bridge-check=warn' || '' }}\n", step)
        self.assertEqual(wf.count('inputs.bridge_check'), 1)
        self.assertIn('        run: ssh -i ~/.ssh/id_deploy -o BatchMode=yes "$U@$H" "$CMD $SHA --checks=$MANIFEST --attempt=$ATTEMPT"\n', step)

    def caddy(self, body, *args):
        # the script's own functions, cut out of it and run on their own (its happy path cannot run in this sandbox)
        src = (HERE / 'deploy-prod.sh').read_text()
        fns = ''
        for name in ('caddy_port_of', 'caddy_with_port'):
            fn = src[src.index(name + '() {'):]
            fns += fn[:fn.index('\nPY\n}\n') + len('\nPY\n}\n')]
        return subprocess.run(['bash', '-c', 'set -euo pipefail\n' + fns + body, 'x', *args], capture_output=True, text=True, timeout=60)

    def test_the_current_link_follows_the_live_release_and_a_dangling_one_is_removed(self):
        # Quest, Dec 14: /home/ubuntu/dazl-current pointed at a deleted folder. point_current is cut out of the script and run on its own.
        src = (HERE / 'deploy-prod.sh').read_text()
        fn = src[src.index('point_current() {'):]
        fn = fn[:fn.index('\n}\n') + 3]
        with tempfile.TemporaryDirectory() as t:
            root = Path(t); live = root / 'dazl-aaaaaaaa-prod'; (live / 'web').mkdir(parents=True)
            link = root / 'dazl-current'
            def run(arg):
                return subprocess.run(['bash', '-c', f'set -euo pipefail\nRELEASE_ROOT={t}\nCURRENT_LINK={link}\nlog() {{ echo "$*"; }}\n' + fn + '\npoint_current "$1"', 'x', arg],
                                      capture_output=True, text=True, timeout=60)
            link.symlink_to(root / 'dazl-deadbeef-prod')
            r = run(str(live)); self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(os.readlink(link), str(live))
            # a folder outside the release pattern is never linked; a link that still resolves is left alone
            for bad in (str(root), str(root / 'elsewhere'), ''):
                r = run(bad); self.assertEqual(r.returncode, 0, r.stderr); self.assertEqual(os.readlink(link), str(live), bad)
            # a dangling link with no release to point at is removed rather than left pointing at nothing
            import shutil; shutil.rmtree(live)
            r = run(''); self.assertEqual(r.returncode, 0, r.stderr)
            self.assertFalse(link.is_symlink()); self.assertIn('pointed at a deleted folder', r.stdout)

    def test_old_releases_are_pruned_down_to_the_live_and_rollback_slots(self):
        # Quest, Dec 14: the disk filled with old releases. Step 10 keeps the new and the previous release, and a release named in a port
        # file only while that port's unit is still running; a stopped slot's file no longer keeps its folder on disk. The bridge check stays.
        src = (HERE / 'deploy-prod.sh').read_text()
        step = src[src.index('# --- 10.'):]
        self.assertIn('keep=" $DIR ${LIVE_WEB%/web} "', step)
        self.assertIn('unit_active "$(basename "$c" .conf)" && held=1', step)
        self.assertIn('[ "$held" = 1 ] && { log "keeping $d: a running port uses it"; continue; }', step)
        self.assertLess(step.index('if [ "$PRUNE" = 1 ]'), step.index('point_current "$DIR"'))
        self.assertIn('BRIDGE=$HERE/check-bridge.py', src)
        self.assertEqual(src[src.index('# --- 8+9.'):src.index('# --- 10.')].count('bridge_check "$SHA" "$NEW" || fail_back'), 2)
        rb = src[src.index('  --rollback)'):src.index('\nesac\n')]
        self.assertLess(rb.index('point_current'), rb.index('bridge_check "$PREV_SHA" "$PREV_PORT"'))

    def test_the_live_line_is_read_and_rewritten_as_the_shared_vectors_say(self):
        # GetFoolish/dazl-qa#49: the home page's bridge reads the same line with the same pattern. The vectors are the same file, byte for
        # byte, as tests/fixtures/caddy-live-port-vectors.json in GetFoolish/dazl-next; change one and this fails until both pins follow.
        raw = (HERE / 'caddy-live-port-vectors.json').read_bytes()
        self.assertEqual(hashlib.sha256(raw).hexdigest(), '64c21d3635b3d949f488c71b62100fe1c78f3b372b9e3bc71136806d8e3d92f5')
        vectors = json.loads(raw)['vectors']
        self.assertGreaterEqual(len(vectors), 10)
        with tempfile.TemporaryDirectory() as t:
            f, out = Path(t) / 'Caddyfile', Path(t) / 'Caddyfile.next'
            for v in vectors:
                with self.subTest(v['name']):
                    f.write_text(v['text'])
                    r = self.caddy('caddy_port_of "$1" "$2"', str(f), 'dazl.ai, www.dazl.ai')
                    self.assertEqual((r.returncode, r.stdout.strip()), (0, '' if v['port'] is None else str(v['port'])), r.stderr)
                    # the switch rewrites that line and no other, or refuses when there is no such line
                    out.unlink(missing_ok=True)
                    r = self.caddy('caddy_with_port "$1" "$2" 3199 "$3"', str(f), 'dazl.ai, www.dazl.ai', str(out))
                    if v['port'] is None:
                        self.assertNotEqual(r.returncode, 0); self.assertFalse(out.exists()); self.assertIn('caddy site block not found', r.stderr)
                        continue
                    self.assertEqual(r.returncode, 0, r.stderr)
                    before, after = v['text'].splitlines(), out.read_text().splitlines()
                    changed = [(a, b) for a, b in zip(before, after) if a != b]
                    self.assertEqual(len(before), len(after)); self.assertEqual(len(changed), 1)
                    self.assertEqual(changed[0][1], changed[0][0].replace(f"localhost:{v['port']}", 'localhost:3199'))
                    self.assertFalse(changed[0][0].lstrip().startswith('#'), 'a commented-out line is never the one rewritten')
                    self.assertEqual(self.caddy('caddy_port_of "$1" "$2"', str(out), 'dazl.ai, www.dazl.ai').stdout.strip(), '3199')

    def test_every_reader_of_the_live_port_uses_that_one_function(self):
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('live_port() { caddy_port_of "$CADDY" "$CADDY_SITE"; }', src)
        self.assertIn("real=$(caddy_port_of /etc/caddy/Caddyfile 'dazl.ai, www.dazl.ai' 2>/dev/null || true)", src)   # stop_port's absolute guard
        self.assertIn('caddy_with_port "$CADDY" "$CADDY_SITE" "$1" "$CADDY.next"', src)
        self.assertEqual(src.count('reverse_proxy localhost:'), 2, 'the pattern is written once for reading and once for rewriting')

    def test_a_bad_bridge_setting_is_refused(self):
        r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), 'a' * 40], env={'PATH': os.environ['PATH'], 'PROD_BRIDGE_CHECK': 'no'}, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_BRIDGE_CHECK must be fatal, warn or off', r.stdout + r.stderr)
        r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), 'a' * 40], env={'PATH': os.environ['PATH'], 'PROD_BRIDGE_URL': 'http://localhost:3110'}, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_BRIDGE_URL must be http://127.0.0.1:<port>', r.stdout + r.stderr)

    def test_a_bad_hydration_setting_is_refused(self):
        r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), 'a' * 40], env={'PATH': os.environ['PATH'], 'PROD_HYDRATION_CHECK': 'off'}, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_HYDRATION_CHECK must be fatal or warn', r.stdout + r.stderr)

    def test_both_smoke_steps_run_the_sign_up_pages_check(self):
        # #1116 acceptance 2. The happy path cannot run in this sandbox (see the module docstring), so this pins the wiring statically: the local smoke
        # on the spare port refuses to switch, and the public smoke (whose failure triggers the auto-rollback) fails, when check-pages.py fails.
        src = (HERE / 'deploy-prod.sh').read_text()
        local = src[src.index('# --- 7. local smoke on the spare'):src.index('# --- 8+9.')]
        self.assertIn('python3 -I "$PAGES" "http://127.0.0.1:$NEW" || { stop_port "$NEW"', local)
        self.assertIn('NOT switching', local[local.index('python3 -I "$PAGES"'):])
        public = src[src.index('public_smoke() {'):src.index('[ ! -L "$OPS" ]')]
        self.assertIn('[ $ok = 1 ] && [ "$pages" = pages ] && { python3 -I "$PAGES" "$PUBLIC_URL" || { ok=0;', public)
        self.assertIn('PAGES=$HERE/check-pages.py', src)
        # the NEW release's two public smokes ask for it ...
        self.assertEqual(src.count('public_smoke "$SHA" "$NEW_INST" pages || fail_back'), 2)
        # ... and no rollback does: a rollback target may predate #1218 (no form action), and an emergency rollback must never be refused for that
        for line in [l for l in src.splitlines() if 'public_smoke "' in l]:
            if 'PREV_SHA' in line or 'OLD_SHA' in line:
                self.assertNotIn(' pages', line, line)
        self.assertEqual(len([l for l in src.splitlines() if 'public_smoke "' in l and ('PREV_SHA' in l or 'OLD_SHA' in l)]), 2, 'the manual and the automatic rollback')

    def test_no_script_builds_or_installs_anything(self):
        bad = []
        for path in [HERE / n for n in BUNDLE] + [INSTALLER]:
            name = path.name
            for n, line in enumerate(path.read_text().splitlines(), 1):
                code = line.lstrip()
                if code.startswith('#') or not BUILD_RE.search(code):
                    continue
                bad.append(f'{name}:{n}: {code[:110]}')
        self.assertEqual(bad, [], 'a production deploy script runs a build or install: the box never builds (NEVER-AGAIN #1)')

    def test_the_artifact_comes_from_pull_release_and_the_release_runs_next_directly(self):
        deploy = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('bash "$PULL" fetch "$SHA"', deploy)
        self.assertIn('bash "$PULL" extract "$SHA"', deploy)
        self.assertIn('no build ran on this box', deploy)
        self.assertIn('Never npm ci / next build', deploy)
        run = (HERE / 'run-release.sh').read_text()
        self.assertIn('exec ./node_modules/.bin/next start', run)
        code = '\n'.join(l for l in run.splitlines() if not l.lstrip().startswith('#'))
        self.assertNotRegex(code, r'\bnpm\b|\bnpx\b')

    def test_the_old_v1_driver_cannot_run_outside_the_tests(self):
        r = subprocess.run(['bash', str(HERE / 'legacy-v1' / 'deploy-prod.sh'), '--status'], capture_output=True, text=True, env={'PATH': os.environ['PATH']})
        self.assertEqual(r.returncode, 64); self.assertIn('test driver', r.stderr)


class CheckInstalled(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.d = Path(self.tmp.name)
        for name in PINNED:
            source, destination = SOURCE[name], self.d / name
            destination.write_bytes(source.read_bytes())
            destination.chmod(source.stat().st_mode & 0o777)

    def tearDown(self):
        self.tmp.cleanup()

    def check(self, *args, path=None):
        return subprocess.run(['bash', str(HERE / 'check-installed.sh'), *args], capture_output=True, text=True, env={'PATH': path or os.environ['PATH']})

    def test_identical_files_pass(self):
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        for name, want in PINNED.items():
            self.assertIn(f'{name}: installed = repo ({want})', r.stdout)

    def test_a_changed_file_fails_and_names_it(self):
        with open(self.d / 'deploy-prod.sh', 'a') as f:
            f.write('# edited on the box\n')
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1)
        self.assertIn('deploy-prod.sh: DIFFERS: installed', r.stdout)
        self.assertIn('run-release.sh: installed = repo', r.stdout)
        self.assertIn('NOT the reviewed ones', r.stdout)

    def test_a_missing_file_fails(self):
        (self.d / 'run-release.sh').unlink()
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1); self.assertIn('run-release.sh: MISSING', r.stdout)

    def test_identical_but_nonexecutable_direct_entrypoints_fail(self):
        # The release operator invokes the deploy driver directly, and systemd ExecStart invokes the runner directly.
        for name in ('deploy-prod.sh', 'run-release.sh'):
            with self.subTest(name=name):
                path = self.d / name
                path.chmod(0o644)
                self.assertEqual(sha(path), PINNED[name])
                r = self.check(str(self.d))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn(f'{name}: NOT EXECUTABLE', r.stdout)
                path.chmod(0o755)

    def test_root_checks_runner_access_as_the_systemd_user(self):
        tool_dir = tempfile.TemporaryDirectory()
        self.addCleanup(tool_dir.cleanup)
        tools = Path(tool_dir.name)
        expected_user = re.search(r'^User=(\S+)$', (HERE / 'dazl-prod@.service').read_text(), re.M)[1]
        # Stand in for a root operator and exercise what an unprivileged user can access on the installed copy.
        for tool, script in {
            'id': '#!/bin/sh\n[ "$1" = -u ] && echo 0\n',
            'runuser': f'''#!/bin/bash
[[ $1 == -u && $2 == {expected_user} && $3 == -- && $4 == test && $5 == -r && $7 == -a && $8 == -x && $6 == "$9" ]] || exit 2
mode=$(stat -c %a -- "$6") || exit 2
(( (8#$mode & 8#005) == 8#005 ))
''',
        }.items():
            path = tools / tool
            path.write_text(script)
            path.chmod(0o755)
        command_path = f'{tools}{os.pathsep}{os.environ["PATH"]}'
        runner = self.d / 'run-release.sh'
        runner.chmod(0o700)
        self.assertEqual(sha(runner), PINNED[runner.name])
        r = self.check(str(self.d), path=command_path)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn(f'run-release.sh: NOT ACCESSIBLE to {expected_user}', r.stdout)
        runner.chmod(0o755)
        self.assertEqual(self.check(str(self.d), path=command_path).returncode, 0)

    def test_a_symlink_in_place_of_a_file_fails(self):
        (self.d / 'run-release.sh').unlink(); (self.d / 'run-release.sh').symlink_to(HERE / 'run-release.sh')
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1); self.assertIn('run-release.sh: MISSING', r.stdout)

    def test_a_script_that_travels_with_the_release_is_not_an_installed_file(self):
        # Intent: after the change, nothing but the installer and the runner is installed by hand; a leftover copy is named, not trusted.
        (self.d / 'pull-release.sh').write_bytes((HERE / 'pull-release.sh').read_bytes())
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1); self.assertIn('UNEXPECTED in deploy directory: pull-release.sh', r.stdout)

    def test_a_missing_directory_and_extra_arguments_fail(self):
        self.assertEqual(self.check(str(self.d / 'nope')).returncode, 1)
        self.assertEqual(self.check(str(self.d), 'extra').returncode, 2)

    def test_unreviewed_files_and_directories_are_named_without_being_followed(self):
        for name in ['test-harness.sh', '.saved', 'older copy', 'subdir', 'link', 'pipe']:
            with self.subTest(name=name):
                path = self.d / name
                if name == 'subdir':
                    path.mkdir()
                elif name == 'link':
                    path.symlink_to(self.d / 'missing-target')
                elif name == 'pipe':
                    os.mkfifo(path)
                else:
                    path.write_text('exit 93\n')
                r = self.check(str(self.d))
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn('UNEXPECTED in deploy directory: ' + name.replace(' ', '\\ '), r.stdout)
                self.assertTrue(os.path.lexists(path))
                path.rmdir() if name == 'subdir' else path.unlink()
        self.assertEqual(self.check(str(self.d)).returncode, 0)

    def test_it_changes_nothing(self):
        before = {n: sha(self.d / n) for n in PINNED}
        self.check(str(self.d))
        self.assertEqual({n: sha(self.d / n) for n in PINNED}, before)
        self.assertEqual(sorted(p.name for p in self.d.iterdir()), sorted(PINNED))


STUBS = {k: V1_STUBS[k] for k in ('curl', 'git')}
STUBS['curl'] = STUBS['curl'].replace('case "$url" in', r'''health_json() {
  emit "$1"
  [ "$has_w" = 0 ] || printf '\n%s' "${2:-200}"
}
case "$url" in''', 1).replace(r'emit "{\"commit\":', r'health_json "{\"ok\":true,\"instance\":\"${FAKE_HEALTH_INSTANCE:-}\",\"commit\":').replace(
    '    [ -f "$FAKE_T/health/$p" ] || exit 7\n',
    r'''    [ -f "$FAKE_T/health/$p" ] || exit 7
    if [ "$p" = "${FAKE_UNHEALTHY_PORT:-}" ]; then
      health_json "{\"ok\":${FAKE_HEALTH_OK:-false},\"commit\":\"$(cat "$FAKE_T/health/$p")\"}" "${FAKE_HEALTH_STATUS:-200}"; exit 0
    fi
''', 1)
STUBS.update({
    # ss -l -t -n -p -H "sport = :PORT" (v2's argument style): one line per fake listener (port file -> pid)
    'ss': '#!/usr/bin/env bash\nwant=; for a in "$@"; do case "$a" in "sport = :"*) want=${a##*:};; esac; done\nfor f in "$FAKE_T"/listen/*; do [ -f "$f" ] || continue; p=${f##*/}; [ -z "$want" ] || [ "$want" = "$p" ] || continue; echo "LISTEN 0 511 *:$p *:* users:((\\"node\\",pid=$(cat "$f"),fd=20))"; done\n',
    # root ownership as the box has it: `stat -c '%u %a'` reports uid FAKE_OWNER (default 0) for any path, every other form is real
    'stat': '#!/usr/bin/env bash\nif [ "${1:-}" = -c ] && [ "${2:-}" = "%u %a" ]; then out=$(/usr/bin/stat "$@") || exit $?; echo "${FAKE_OWNER:-0} ${out#* }"; exit 0; fi\nexec /usr/bin/stat "$@"\n',
    'systemctl': r'''#!/usr/bin/env bash
echo "$*" >> "$FAKE_T/systemctl.log"
case "$1" in
  is-enabled)
    file="$FAKE_T/$2.boot"
    if [ -f "$file" ]; then state=$(cat "$file")
    elif [ "$2" = dazl-prod@3104.service ]; then state=enabled
    else state=disabled; fi
    echo "$state"
    [ "$state" = enabled ] ;;
  enable|disable) echo "${1}d" > "$FAKE_T/$3.boot" ;;
  *) exit 0 ;;
esac
''',
    'caddy': '#!/usr/bin/env bash\nexit 0\n',
    # free space: FAKE_DF_AVAIL bytes on every filesystem when set (the disk preflight), the real df otherwise
    'df': '#!/usr/bin/env bash\nif [ -n "${FAKE_DF_AVAIL:-}" ]; then echo Avail; echo "$FAKE_DF_AVAIL"; exit 0; fi\nexec /usr/bin/df "$@"\n',
    'sudo': '#!/usr/bin/env bash\necho "$*" >> "$FAKE_T/sudo.log"\nexit 1\n',
})


class V2Refusals(unittest.TestCase):
    """deploy-prod.sh v2 as installed: root-owned scripts in one directory, stand-ins for the host, a live release on :3104."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); T = self.t = Path(self.tmp.name)
        for d in ('bin', 'lib', 'ops', 'portconf', 'rel', 'health', 'listen', 'data', 'static'):
            (T / d).mkdir()
        (T / 'lib').chmod(0o755)
        for name in BUNDLE:
            (T / 'lib' / name).write_bytes((HERE / name).read_bytes()); (T / 'lib' / name).chmod(0o755)
        for name in SHARED:
            (T / name).write_bytes((HERE.parent / name).read_bytes()); (T / name).chmod(0o755)
        self.DEPLOY = str(T / 'lib' / 'deploy-prod.sh')
        for name, body in STUBS.items():
            (T / 'bin' / name).write_text(body); (T / 'bin' / name).chmod(0o755)
        (T / 'Caddyfile').write_text('dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3104\n}\n')
        self.live = T / 'rel' / f'dazl-{A[:8]}-prod' / 'web'; self.live.mkdir(parents=True)
        # the live release: a real process running from its web/, with a fixed env (the deploy copies /proc/<pid>/environ into the release env,
        # so nothing from the test runner's own env may reach it)
        self.proc = subprocess.Popen(['sleep', '600'], cwd=self.live, env={'PATH': os.environ['PATH']})
        (T / 'listen' / '3104').write_text(str(self.proc.pid)); (T / 'health' / '3104').write_text(A)
        (T / 'run.env').write_text('DAZL_MAIL=on\n')

    def tearDown(self):
        self.proc.kill(); self.proc.wait(); self.tmp.cleanup()

    def env(self, **over):
        T = self.t
        e = {'PATH': f"{T / 'bin'}:{os.environ['PATH']}", 'FAKE_T': str(T), 'HOME': str(T),
             'PROD_CADDYFILE': str(T / 'Caddyfile'), 'PROD_OPS_DIR': str(T / 'ops'), 'PROD_PORTCONF_DIR': str(T / 'portconf'),
             'PROD_DB': str(T / 'data' / 'prod.db'), 'PROD_STATIC_DIR': str(T / 'static'), 'PROD_RELEASE_ROOT': str(T / 'rel'), 'PROD_BACKUP_DIR': str(T / 'backups'),
             'PROD_APP_USER': getpass.getuser(), 'PROD_RUN_ENV': str(T / 'run.env'), 'PROD_PUBLIC_URL': 'https://dazl.test',
             'PROD_STABLE_S': '0', 'PROD_PRUNE': '0', 'PROD_ENABLE_AT_BOOT': '0', 'PROD_MIN_AVAIL_MB': '0',
             'PROD_REPO_URL': 'https://example.test/dazl.git', 'PROD_PREBUILT_BASE_URL': 'https://example.test/rel', 'PROD_PREBUILT_DIR': str(T / 'dl')}
        e.update({k: str(v) for k, v in over.items()})
        return e

    def run_deploy(self, *args, **over):
        return subprocess.run(['bash', self.DEPLOY, *args], env=self.env(**over), capture_output=True, text=True, timeout=120)

    def log(self, name):
        p = self.t / name
        return p.read_text() if p.exists() else ''

    def assert_nothing_changed(self):
        self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')
        self.assertFalse((self.t / 'backups').exists(), 'a backup was taken')
        self.assertFalse((self.t / 'dl').exists(), 'something was downloaded')
        self.assertIn('reverse_proxy localhost:3104', (self.t / 'Caddyfile').read_text())
        self.assertEqual(sorted(p.name for p in (self.t / 'rel').iterdir()), [f'dazl-{A[:8]}-prod'])
        self.assertEqual(self.log('sudo.log'), '')

    def test_a_script_not_owned_by_root_is_refused_before_anything(self):
        r = self.run_deploy(A, FAKE_OWNER='1000')
        self.assertEqual(r.returncode, 1); self.assertIn('is not root-owned / root-writable only; nothing done', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_a_script_that_others_can_write_is_refused(self):
        (self.t / 'lib' / 'run-release.sh').chmod(0o775)
        r = self.run_deploy(A)
        self.assertEqual(r.returncode, 1); self.assertIn('run-release.sh is not root-owned', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_a_missing_or_untrusted_pages_check_is_refused(self):
        # #1116: the deploy never runs without its sign-up pages check, and never runs one anybody but root could have written
        (self.t / 'lib' / 'check-pages.py').chmod(0o775)
        r = self.run_deploy(A)
        self.assertEqual(r.returncode, 1); self.assertIn('check-pages.py is not root-owned', r.stdout + r.stderr)
        self.assert_nothing_changed()
        (self.t / 'lib' / 'check-pages.py').unlink()
        r = self.run_deploy(A)
        self.assertEqual(r.returncode, 1); self.assertIn('check-pages.py is not root-owned', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_a_missing_run_release_script_is_refused(self):
        (self.t / 'lib' / 'run-release.sh').unlink()
        r = self.run_deploy(A)
        self.assertEqual(r.returncode, 1); self.assertIn('run-release.sh is not root-owned', r.stdout + r.stderr)

    def test_bad_settings_and_arguments_are_refused(self):
        for over, msg in (({'PROD_PORTS': '3104 3104'}, 'PROD_PORTS must be two different 31xx ports'), ({'PROD_PORTS': '8080 8081'}, 'PROD_PORTS must be two different 31xx ports'),
                          ({'PROD_STABLE_S': 'x'}, 'PROD_STABLE_S must be 0-999'), ({'PROD_KEEP_BACKUPS': '0'}, 'PROD_KEEP_BACKUPS must be >= 1'),
                          ({'PROD_HEALTH_MAX_TIME': '0'}, 'PROD_HEALTH_MAX_TIME must be 1-99 seconds')):
            r = self.run_deploy(A, **over)
            self.assertEqual(r.returncode, 1, over); self.assertIn(msg, r.stdout + r.stderr, over)
        for arg in ('abc', 'A' * 40, 'a' * 39, '--bogus'):
            r = self.run_deploy(arg); self.assertEqual(r.returncode, 1, arg); self.assertIn('not a full commit', r.stdout + r.stderr, arg)
        self.assert_nothing_changed()

    def test_a_symlinked_ops_directory_is_refused(self):
        (self.t / 'ops').rmdir(); (self.t / 'ops').symlink_to(self.t / 'data')
        r = self.run_deploy(A)
        self.assertEqual(r.returncode, 1); self.assertIn('is a symlink; nothing done', r.stdout + r.stderr)

    def test_caddy_not_pointing_at_either_port_refuses(self):
        (self.t / 'Caddyfile').write_text('dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:9999\n}\n')
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn("not 3104/3105; nothing done", r.stdout + r.stderr)

    def test_nothing_listening_on_the_live_port_refuses(self):
        (self.t / 'listen' / '3104').unlink()
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('nothing listens on the live port 3104; nothing done', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_a_missing_database_refuses_before_any_backup_or_download(self):
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('is missing or not a regular file; nothing done', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def _db(self, env_lines):
        import sqlite3
        db = self.t / 'data' / 'prod.db'; c = sqlite3.connect(db); c.execute('CREATE TABLE IF NOT EXISTS x (a)'); c.commit(); c.close()
        (self.t / 'run.env').write_text(f'DB_PATH={db}\n' + ''.join(f'{l}\n' for l in env_lines))

    def test_a_release_env_without_mail_settings_is_refused_before_anything_is_deployed(self):
        # #1089: without SYSTEM_MAIL_SMTP_URL and SYSTEM_MAIL_FROM every verification, reset and play email stays in the host's outbox
        for lines in ([], ['SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'], ['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465'],
                      ['SYSTEM_MAIL_SMTP_URL=', 'SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'],
                      ['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM="   "']):
            self._db(lines)
            r = self.run_deploy('b' * 40)
            self.assertEqual(r.returncode, 1, lines)
            self.assertIn('has no SYSTEM_MAIL_SMTP_URL and SYSTEM_MAIL_FROM (both non-empty)', r.stdout + r.stderr, lines)
            self.assertFalse((self.t / 'dl').exists(), 'nothing was downloaded')
            self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')
            self.assertIn('reverse_proxy localhost:3104', (self.t / 'Caddyfile').read_text())

    def _live_env(self, extra):
        # restart the fake live release with these variables in its process env (prod's mail settings come from there AND the run env)
        self.proc.kill(); self.proc.wait()
        self.proc = subprocess.Popen(['sleep', '600'], cwd=self.live, env={'PATH': os.environ['PATH'], **extra})
        (self.t / 'listen' / '3104').write_text(str(self.proc.pid))

    def test_mail_settings_from_the_live_process_count_and_the_run_env_overrides_them(self):
        self._live_env({'SYSTEM_MAIL_SMTP_URL': 'smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM': 'dazl <leads@notify.example>'})
        self._db([])
        r = self.run_deploy('b' * 40)
        self.assertNotIn('SYSTEM_MAIL', r.stdout + r.stderr); self.assertIn('prebuilt fetch/verify failed', r.stdout + r.stderr)
        self._db(['SYSTEM_MAIL_SMTP_URL='])   # the run env's empty value wins over the live one: refused
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('has no SYSTEM_MAIL_SMTP_URL and SYSTEM_MAIL_FROM (both non-empty)', r.stdout + r.stderr)

    def test_a_release_env_with_both_mail_settings_goes_past_the_mail_check(self):
        self._db(['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'])
        r = self.run_deploy('b' * 40)
        self.assertNotIn('SYSTEM_MAIL', r.stdout + r.stderr)
        self.assertIn('prebuilt fetch/verify failed', r.stdout + r.stderr, 'it reached the next step (no artifact exists in the sandbox)')

    # Intent (review): the folder the page files are published to is part of the rollout, checked before anything is touched.
    def test_a_missing_page_file_folder_stops_before_anything(self):
        self._db(['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'])
        r = self.run_deploy('b' * 40, PROD_STATIC_DIR=str(self.t / 'nowhere'))
        self.assertEqual(r.returncode, 1); self.assertIn('page files of both releases', r.stdout + r.stderr); self.assertIn('nothing done', r.stdout + r.stderr)
        self.assertFalse((self.t / 'backups').exists())

    def test_too_little_disk_for_the_backup_and_a_release_stops_before_anything(self):
        # Dec 2026 (prod-deploy #115 stopped on low_disk mid-run): the preflight runs before the backup, the download and any pruning
        self._db(['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'])
        r = self.run_deploy('b' * 40, FAKE_DF_AVAIL=str(3 * 1024 ** 3), PROD_MIN_FREE_BYTES=str(3 * 1024 ** 3))
        self.assertEqual(r.returncode, 1); self.assertIn('ALERT low_disk', r.stdout + r.stderr); self.assertIn('nothing done', r.stdout + r.stderr)
        self.assert_nothing_changed()
        r = self.run_deploy('b' * 40, FAKE_DF_AVAIL='x')
        self.assertEqual(r.returncode, 1); self.assertIn('cannot read the free space', r.stdout + r.stderr)
        self.assert_nothing_changed()
        r = self.run_deploy('b' * 40, PROD_MIN_FREE_BYTES='3G')
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_MIN_FREE_BYTES must be a whole number', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_enough_disk_goes_past_the_preflight(self):
        self._db(['SYSTEM_MAIL_SMTP_URL=smtps://u:p@smtp.example:465', 'SYSTEM_MAIL_FROM="dazl <leads@notify.example>"'])
        r = self.run_deploy('b' * 40, FAKE_DF_AVAIL=str(10 * 1024 ** 3), PROD_MIN_FREE_BYTES=str(1024 ** 3))
        self.assertNotIn('low_disk', r.stdout + r.stderr); self.assertIn('0/10 disk ok', r.stdout + r.stderr)
        self.assertIn('1/10 db backup', r.stdout + r.stderr, 'it reached the backup')

    def test_only_three_pre_deploy_copies_are_kept_by_default(self):
        self.assertIn('KEEP_BACKUPS=${PROD_KEEP_BACKUPS-3}', (HERE / 'deploy-prod.sh').read_text())

    def test_a_database_with_a_second_hard_link_is_refused(self):
        import sqlite3
        db = self.t / 'data' / 'prod.db'; sqlite3.connect(db).close(); os.link(db, self.t / 'data' / 'other.db')
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('has another hard link; nothing done', r.stdout + r.stderr)
        self.assert_nothing_changed()

    def test_stop_port_refuses_the_live_port(self):
        r = self.run_deploy('--stop-port', '3104')
        self.assertEqual(r.returncode, 1)
        self.assertIn('REFUSING to stop :3104: Caddy points dazl.ai at it', r.stdout + r.stderr)
        self.assertNotRegex(self.log('systemctl.log'), r'\bstop\b')

    def test_stop_port_takes_only_the_two_ports(self):
        r = self.run_deploy('--stop-port', '3999')
        self.assertEqual(r.returncode, 1); self.assertIn('--stop-port takes 3104 or 3105', r.stdout + r.stderr)
        r = self.run_deploy('--stop-port')
        self.assertEqual(r.returncode, 1)

    @unittest.skipIf(Path('/etc/caddy/Caddyfile').exists(), 'this machine has a real Caddyfile')
    def test_stop_port_cannot_stop_anything_when_the_real_caddyfile_is_unreadable(self):
        # the absolute guard: even with a Caddyfile override that says :3104 is live, the script also reads the REAL
        # /etc/caddy/Caddyfile and refuses to stop any port when it cannot: a test run or a mis-set override cannot take prod down
        r = self.run_deploy('--stop-port', '3105')
        self.assertEqual(r.returncode, 1)
        self.assertIn('REFUSING to stop :3105: cannot read the real dazl.ai port from /etc/caddy/Caddyfile', r.stdout + r.stderr)
        self.assertIn('did not stop :3105', r.stdout + r.stderr)
        self.assertNotRegex(self.log('systemctl.log'), r'\bstop\b|\breset-failed\b|\bdisable\b')

    def test_rollback_with_no_recorded_deploy_refuses(self):
        r = self.run_deploy('--rollback')
        self.assertEqual(r.returncode, 1); self.assertIn('no previous deploy recorded', r.stdout + r.stderr)

    def test_rollback_refuses_a_previous_port_that_does_not_answer_its_recorded_commit(self):
        (self.t / 'ops' / 'prod-state').write_text(f'PREV_PORT=3105\nPREV_SHA={"c" * 40}\nNEW_SHA={A}\nNEW_PORT=3104\n')
        (self.t / 'health' / '3105').write_text('d' * 40)   # :3105 now serves something else
        r = self.run_deploy('--rollback')
        self.assertEqual(r.returncode, 1)
        self.assertIn(f"previous port 3105 answers '{'d' * 40}', not the recorded {'c' * 40}; refusing (nothing changed)", r.stdout + r.stderr)
        self.assertIn('reverse_proxy localhost:3104', (self.t / 'Caddyfile').read_text())
        self.assertNotRegex(self.log('systemctl.log'), r'\breload\b')

    def test_rollback_refuses_when_there_is_no_target_recorded_or_it_is_already_live(self):
        (self.t / 'ops' / 'prod-state').write_text('PREV_PORT=none\nPREV_SHA=\nNEW_SHA=\nNEW_PORT=\n')
        r = self.run_deploy('--rollback'); self.assertIn('no rollback target recorded', r.stdout + r.stderr)
        (self.t / 'ops' / 'prod-state').write_text(f'PREV_PORT=3104\nPREV_SHA={A}\nNEW_SHA={A}\nNEW_PORT=3105\n')
        r = self.run_deploy('--rollback'); self.assertIn('dazl.ai already points at :3104', r.stdout + r.stderr)

    def test_rollback_refuses_unhealthy_target_even_with_the_recorded_commit(self):
        previous = 'c' * 40
        state = self.t / 'ops' / 'prod-state'
        recorded = f'PREV_PORT=3105\nPREV_SHA={previous}\nNEW_SHA={A}\nNEW_PORT=3104\n'
        caddy = self.t / 'Caddyfile'
        live_config = caddy.read_text()
        (self.t / 'health' / '3105').write_text(previous)
        (self.t / 'assets').mkdir(); (self.t / 'assets' / 'ok').write_text('ok')
        # /api/health includes the expected commit even when a database check returns 503.
        for status, ok in [(503, 'false'), (200, 'false'), (503, 'true')]:
            with self.subTest(status=status, ok=ok):
                state.write_text(recorded)
                caddy.write_text(live_config)
                (self.t / 'systemctl.log').write_text('')
                r = self.run_deploy('--rollback', PROD_SMOKE_PATHS='/ok', PROD_BRIDGE_CHECK='off',
                                    FAKE_UNHEALTHY_PORT='3105', FAKE_HEALTH_STATUS=status, FAKE_HEALTH_OK=ok)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                self.assertIn('previous port 3105', r.stdout)
                self.assertEqual(state.read_text(), recorded)
                self.assertEqual(caddy.read_text(), live_config)
                self.assertNotRegex(self.log('systemctl.log'), r'\breload\b')

    def test_status_is_read_only(self):
        r = self.run_deploy('--status')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('live port (Caddy dazl.ai, www.dazl.ai): 3104', r.stdout)
        self.assertIn(f'health=[{A} -]', r.stdout)
        self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')

    def test_status_does_not_create_release_directories(self):
        # The production runbook tells operators to use --status to investigate the live and rollback slots.
        ops = self.t / 'new-ops'
        portconf = self.t / 'new-config' / 'ports'
        r = self.run_deploy('--status', PROD_OPS_DIR=str(ops), PROD_PORTCONF_DIR=str(portconf))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('state: none', r.stdout)
        self.assertIn(f'health=[{A} -]', r.stdout)
        self.assertFalse(ops.exists(), 'status created the operations directory')
        self.assertFalse(portconf.parent.exists(), 'status created the port configuration directories')

    def test_a_second_deploy_at_the_same_time_is_refused(self):
        import fcntl
        lock = Path('/run/lock/dazl-prod-deploy.lock')
        try:
            fh = open(lock, 'a')
        except OSError as e:
            self.skipTest(f'cannot open {lock}: {e}')
        try:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            r = self.run_deploy('b' * 40)
            self.assertEqual(r.returncode, 1); self.assertIn('another prod deploy/rollback is running', r.stdout + r.stderr)
            self.assert_nothing_changed()
        finally:
            fh.close()



class V2AdoptsALiveSlotOutsideThePair(V2Refusals):
    """Caddy points at a 31xx release outside 3104/3105 (prod on dazl-prod@3181, started by hand, Dec 2026): the deploy adopts it as the
    rollback slot, keeps it running, deploys to a free pair port and records what is live. Inherits every V2Refusals case, re-run on :3104."""

    STALE = f'PREV_PORT=3104\nPREV_SHA={"7" * 40}\nNEW_SHA={"2" * 40}\nNEW_PORT=3105\n'

    def live_on(self, port, cwd=None):
        self.proc.kill(); self.proc.wait()
        self.proc = subprocess.Popen(['sleep', '600'], cwd=cwd or self.live, env={'PATH': os.environ['PATH']})
        for f in (self.t / 'listen').iterdir():
            f.unlink()
        (self.t / 'listen' / str(port)).write_text(str(self.proc.pid)); (self.t / 'health' / str(port)).write_text(A)
        (self.t / 'Caddyfile').write_text(f'dazl.ai, www.dazl.ai {{\n\treverse_proxy localhost:{port}\n}}\n')

    def state(self):
        return (self.t / 'ops' / 'prod-state').read_text()

    def test_the_live_slot_is_adopted_and_the_state_is_rewritten_from_what_is_live(self):
        self.live_on(3181); (self.t / 'ops' / 'prod-state').write_text(self.STALE)
        r = self.run_deploy('b' * 40)
        out = r.stdout + r.stderr
        self.assertIn('adopted live :3181', out); self.assertIn('deploying to free pair port :3104', out)
        self.assertIn('live :3181', out); self.assertIn('spare :3104', out)
        self.assertEqual(self.state(), f'PREV_PORT=none\nPREV_SHA=\nNEW_SHA={A}\nNEW_PORT=3181\n')
        # it stopped at the next refusal (no database in the sandbox): nothing started, stopped or switched, :3181 untouched
        self.assertEqual(r.returncode, 1); self.assertIn('is missing or not a regular file; nothing done', out)
        self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')
        self.assertIn('reverse_proxy localhost:3181', (self.t / 'Caddyfile').read_text())
        self.assertIsNone(self.proc.poll(), 'the adopted release is still running')

    def test_a_busy_pair_port_is_never_the_spare(self):
        self.live_on(3181)
        other = subprocess.Popen(['sleep', '600'], cwd=self.live, env={'PATH': os.environ['PATH']})
        try:
            (self.t / 'listen' / '3104').write_text(str(other.pid))
            r = self.run_deploy('b' * 40)
            self.assertIn('deploying to free pair port :3105', r.stdout + r.stderr)
            (self.t / 'listen' / '3105').write_text(str(other.pid)); (self.t / 'ops' / 'prod-state').write_text(self.STALE)
            r = self.run_deploy('b' * 40)
            self.assertEqual(r.returncode, 1)
            self.assertIn('both 3104 and 3105 are in use; free one with --stop-port; nothing done', r.stdout + r.stderr)
            self.assertEqual(self.state(), self.STALE, 'a refused run leaves the state as it was')
            self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')
        finally:
            other.kill(); other.wait()

    def test_a_live_port_that_is_not_a_dazl_release_is_not_adopted(self):
        self.live_on(3181, cwd=self.t / 'data'); (self.t / 'ops' / 'prod-state').write_text(self.STALE)
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('is neither dazl-prod@3181 nor a dazl release; not adopting it; nothing done', r.stdout + r.stderr)
        self.assertEqual(self.state(), self.STALE)
        self.assertIn('reverse_proxy localhost:3181', (self.t / 'Caddyfile').read_text())

    def test_nothing_listening_on_an_outside_live_port_refuses(self):
        self.live_on(3181); (self.t / 'listen' / '3181').unlink()
        r = self.run_deploy('b' * 40)
        self.assertEqual(r.returncode, 1); self.assertIn('nothing listens on the live port 3181; nothing done', r.stdout + r.stderr)

    def test_status_shows_the_adopted_port(self):
        self.live_on(3181)
        r = self.run_deploy('--status')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('live port (Caddy dazl.ai, www.dazl.ai): 3181', r.stdout); self.assertIn(f':3181 health=[{A} -]', r.stdout)

    def test_stop_port_takes_the_recorded_rollback_port_outside_the_pair(self):
        r = self.run_deploy('--stop-port', '3181')
        self.assertEqual(r.returncode, 1); self.assertIn('--stop-port takes 3104 or 3105 (or the recorded rollback port)', r.stdout + r.stderr)
        (self.t / 'ops' / 'prod-state').write_text(f'PREV_PORT=3181\nPREV_SHA={A}\nNEW_SHA={"b" * 40}\nNEW_PORT=3104\n')
        r = self.run_deploy('--stop-port', '3181')
        self.assertNotIn('--stop-port takes', r.stdout + r.stderr)

    def test_rollback_returns_to_the_adopted_slot_and_moves_boot_to_it(self):
        B = 'b' * 40
        self.live_on(3181)
        new = subprocess.Popen(['sleep', '600'], cwd=self.live, env={'PATH': os.environ['PATH']})
        try:
            (self.t / 'listen' / '3104').write_text(str(new.pid)); (self.t / 'health' / '3104').write_text(B)
            (self.t / 'Caddyfile').write_text('dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3104\n}\n')
            (self.t / 'ops' / 'prod-state').write_text(f'PREV_PORT=3181\nPREV_SHA={A}\nNEW_SHA={B}\nNEW_PORT=3104\n')
            (self.t / 'assets').mkdir(); (self.t / 'assets' / 'ok').write_text('ok')
            # Quest, Dec 14: /home/ubuntu/dazl-current pointed at a deleted folder. A rollback points it at the release it switched to.
            rel = self.live.parent
            (self.t / 'portconf').mkdir(exist_ok=True); (self.t / 'portconf' / '3181.conf').write_text(f'DAZL_RELEASE={rel}\n')
            (self.t / 'rel' / 'dazl-current').symlink_to(self.t / 'rel' / 'dazl-deadbeef-prod')
            # The right SHA without an instance must not authorize a switch.
            opts = dict(PROD_SMOKE_PATHS='/ok', PROD_BRIDGE_CHECK='off', PROD_ENABLE_AT_BOOT='1')
            denied = self.run_deploy('--rollback', **opts)
            self.assertEqual(denied.returncode, 1, denied.stdout + denied.stderr)
            self.assertIn('reported no valid instance', denied.stdout + denied.stderr)
            self.assertIn('reverse_proxy localhost:3104', (self.t / 'Caddyfile').read_text())
            self.assertNotRegex(self.log('systemctl.log'), r'(?m)^(enable|disable|stop) ')
            r = self.run_deploy('--rollback', FAKE_HEALTH_INSTANCE='adopted-3181', **opts)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertEqual(os.readlink(self.t / 'rel' / 'dazl-current'), str(rel))
            self.assertIn('reverse_proxy localhost:3181', (self.t / 'Caddyfile').read_text())
            self.assertEqual(self.state(), f'PREV_PORT=3104\nPREV_SHA={B}\nNEW_SHA={A}\nNEW_PORT=3181\n')
            sc = self.log('systemctl.log')
            self.assertIn('enable --quiet dazl-prod@3181.service', sc); self.assertIn('disable --quiet dazl-prod@3104.service', sc)
            self.assertNotIn('disable --quiet dazl-prod@3105.service', sc)
            self.assertNotRegex(sc, r'\bstop\b')
        finally:
            new.kill(); new.wait()


class BootTransaction(unittest.TestCase):
    """#1189. Run both real switch paths with private files and in-shell proxy and unit stand-ins."""

    def exercise(self, mode, fault='', initial='disabled', source='enabled', manage='1', origin='healthy'):
        src = (HERE / 'deploy-prod.sh').read_text()
        helpers = src[src.index('write_state() {'):src.index('# public smoke:')]
        if mode == 'deploy':
            action = src[src.index('# --- 8+9.'):src.index('if [ "$PRUNE" = 1 ]')]
            action += src[src.index('log "10/10 DONE:'):]
        else:
            action = 'case --rollback in\n' + src[src.index('  --rollback)'):src.index('\nesac\n')] + '\nesac\n'
        shell = r'''
set -euo pipefail
OPS=$1 PORTCONF=$1 STATE=$1/prod-state
fault=$2 ENABLE_AT_BOOT=$3 origin=$6
LIVE=3104 NEW=3105 OLD_SHA=$4 SHA=$5 NEW_INST=next
T0=0 STABLE_S=1 MAINPID=0 PUBLIC_URL=https://fixture.invalid PUBLISH=x STATIC_DIR=y LIVE_WEB=z DIR=w
sleep() { :; }
as_app() { echo "publish $*" >> "$OPS/commands"; }
log() { echo "$*"; }
die() { log "$*"; exit 1; }
unit_active() { [[ $fault != legacy* ]]; }
release_web() { [ "$1" = "$OPS/legacy/web" ] && [ "$fault" != legacy ]; }
port_pids() { echo 123; }
readlink() { echo "$OPS/legacy/web"; }
live_port() { cat "$OPS/routing"; }
point_current() { :; }
systemctl() {
  local slot=${!#} current
  slot=${slot#dazl-prod@}; slot=${slot%.service}
  echo "$1:$slot" >> "$OPS/commands"
  case "$1" in
    is-enabled)
      current=$(cat "$OPS/$slot")
      if [ "$slot:$fault" = 3105:routing-drift ]; then
        echo 3105 > "$OPS/routing"
        return 1
      fi
      echo "$current"
      [ "$current" = enabled ] ;;
    enable)
      if [ "$slot" = 3105 ]; then
        [ "$fault" != enable-refused ] || return 1
        [ "$fault" != enable-lied ] || return 0
      elif [ "$fault" = rearm-failed ]; then return 1; fi
      echo enabled > "$OPS/$slot"
      [ "$slot:$fault" != 3105:enable-partial ] ;;
    disable)
      [ "$slot:$fault" != 3104:disable-lied ] || return 0
      echo disabled > "$OPS/$slot"
      [ "$slot:$fault" != 3104:disable-partial ] && [ "$slot:$fault" != 3104:rearm-failed ] ;;
    show) echo 0 ;;
    *) return 97 ;;
  esac
}
switch_caddy() {
  echo "switch:$1:$(cat "$OPS/3104"):$(cat "$OPS/3105")" >> "$OPS/commands"
  [ "$1:$fault" != 3105:refused ] && [ "$1:$fault" != 3105:legacy-refused ] || return 1
  [ "$1:$fault" != 3104:return-failed ] || return 1
  echo "$1" > "$OPS/routing"
  [ "$1:$fault" != 3105:unknown ] && [ "$1:$fault" != 3104:return-unknown ] || return 2
}
health() {
  case "$1" in
    *:3105)
      if [ "$fault" = missing-target-instance ]; then echo "$SHA -"; else echo "$SHA next"; fi ;;
    *:3104)
      echo "origin-health:${2:-identity}" >> "$OPS/commands"
      case "$origin" in
        offline) return 1 ;;
        unhealthy) echo "- -" ;;
        wrong-release) echo "$SHA other" ;;
        missing-instance) echo "$OLD_SHA -" ;;
        blank-instance) echo "$OLD_SHA" ;;
        *) echo "$OLD_SHA restarted" ;;
      esac ;;
    *) return 1 ;;
  esac
}
public_smoke() {
  [ "$fault" != return-smoke ] || return 1
  if [ "$1" != "$SHA" ]; then
    echo "origin-public:${2:-none}" >> "$OPS/commands"
    [ "$origin" != different-public-instance ] || [ "${2:-}" != restarted ]
    return
  fi
  case "$fault" in
    smoke|return-failed|return-unknown) return 1 ;;
    target-drift) echo disabled > "$OPS/3105" ;;
  esac
  return 0
}
hydration_check() { :; }
bridge_check() { [ "$fault" != bridge ]; }
stop_port() { echo "stop:$1" >> "$OPS/commands"; }
'''
        with tempfile.TemporaryDirectory() as d:
            t = Path(d)
            previous = f'PREV_PORT=3105\nPREV_SHA={"b" * 40}\nNEW_SHA={A}\nNEW_PORT=3104\n'
            if origin == 'wrong-port':
                previous = previous.replace('NEW_PORT=3104', 'NEW_PORT=3106')
            (t / 'prod-state').write_text(previous)
            (t / '3104').write_text(source + '\n')
            (t / '3105').write_text(initial + '\n')
            (t / 'routing').write_text('3104\n')
            (t / 'commands').touch()
            (t / '3105.conf').write_text('DAZL_RELEASE=/fixture\n')
            (t / 'legacy').mkdir()
            (t / 'legacy' / '.release.env').touch()
            if fault != 'record':
                (t / 'prod.env.next').touch()
            if fault == 'state':
                (t / 'prod-state.tmp').mkdir()
            p = subprocess.run(['bash', '-c', shell + helpers + '\n' + action, 'test', d, fault, manage, A, 'b' * 40, origin],
                               capture_output=True, text=True, timeout=15, env={'PATH': os.environ['PATH']})
            self.assertNotIn('command not found', p.stderr)
            self.assertNotIn('unbound variable', p.stderr)
            self.assertIn(p.returncode, (0, 1, 3), p.stdout + p.stderr)
            if p.returncode == 1:
                self.assertNotIn('10/10 DONE', p.stdout)
                self.assertNotIn('ROLLED BACK:', p.stdout)
                self.assertEqual((t / 'prod-state').read_text(), previous)
            else:
                self.assertIn('10/10 DONE' if mode == 'deploy' else 'ROLLED BACK:', p.stdout)
                self.assertEqual((t / 'prod-state').read_text(), f'PREV_PORT=3104\nPREV_SHA={A}\nNEW_SHA={"b" * 40}\nNEW_PORT=3105\n')
            if fault.startswith('legacy-'):
                expected = str(t / 'legacy') if not p.returncode else '/fixture'
                self.assertEqual((t / '3105.conf').read_text(), f'DAZL_RELEASE={expected}\n')
                self.assertEqual(list(t.glob('.boot-*')), [])
            return (p.returncode, *((t / f).read_text().strip() for f in ('routing', '3104', '3105')),
                    (t / 'commands').read_text(), p.stdout + p.stderr)

    def test_target_must_be_persistently_enabled_before_either_switch(self):
        for mode in ('deploy', 'rollback'):
            for fault in ('enable-refused', 'enable-lied', 'enable-partial', 'legacy'):
                with self.subTest(mode=mode, fault=fault):
                    result = self.exercise(mode, fault)
                    self.assertEqual(result[:4], (1, '3104', 'enabled', 'disabled'), result)
                    self.assertNotIn('switch:', result[4])
                    self.assertNotIn('disable:3104', result[4])
            for initial in ('masked', 'enabled-runtime', ''):
                with self.subTest(mode=mode, initial=initial):
                    result = self.exercise(mode, initial=initial)
                    self.assertEqual(result[:4], (1, '3104', 'enabled', initial), result)
                    self.assertNotRegex(result[4], r'(?m)^(enable|disable|switch):')

    def test_refused_boot_preparation_stops_only_a_new_deploy_candidate(self):
        for mode in ('deploy', 'rollback'):
            for options in ({'initial': 'masked'}, {'source': 'enabled-runtime'}, {'fault': 'legacy'},
                            {'fault': 'enable-refused'}, {'fault': 'enable-lied'}, {'fault': 'enable-partial'}):
                with self.subTest(mode=mode, **options):
                    result = self.exercise(mode, **options)
                    self.assertEqual(result[:2], (1, '3104'), result)
                    commands = result[4].splitlines()
                    self.assertFalse(any(c.startswith('switch:') for c in commands), result)
                    self.assertEqual([c for c in commands if c.startswith('stop:')],
                                     ['stop:3105'] if mode == 'deploy' else [], result)
                    if options.get('fault') == 'enable-partial' and mode == 'deploy':
                        self.assertLess(commands.index('disable:3105'), commands.index('stop:3105'))

    def test_refused_boot_preparation_keeps_a_possible_live_candidate_running(self):
        result = self.exercise('deploy', 'routing-drift')
        self.assertEqual(result[:2], (1, '3105'), result)
        self.assertNotRegex(result[4], r'(?m)^(stop|enable|disable|switch):')

    def test_success_orders_both_verifications_and_keeps_the_previous_process(self):
        for mode in ('deploy', 'rollback'):
            with self.subTest(mode=mode):
                result = self.exercise(mode)
                self.assertEqual(result[:4], (0, '3105', 'disabled', 'enabled'), result)
                self.assertIn('enable:3105\nis-enabled:3105\nswitch:3105:enabled:enabled', result[4])
                self.assertIn('disable:3104\nis-enabled:3104\nis-enabled:3105', result[4])
                self.assertNotIn('stop:', result[4])
                skipped = self.exercise(mode, manage='0')
                self.assertEqual(skipped[:4], (0, '3105', 'enabled', 'disabled'), skipped)
                self.assertNotRegex(skipped[4], r'(?m)^(enable|disable|is-enabled):')
        result = self.exercise('rollback', 'bridge')
        self.assertEqual(result[:4], (3, '3105', 'disabled', 'enabled'), result)

    def test_known_failure_restores_the_original_enablement_after_returning_traffic(self):
        for mode in ('deploy', 'rollback'):
            for fault in ['refused', 'smoke', 'disable-lied', 'disable-partial', 'target-drift', 'state'] + (['record'] if mode == 'deploy' else []):
                with self.subTest(mode=mode, fault=fault):
                    result = self.exercise(mode, fault)
                    self.assertEqual(result[:4], (1, '3104', 'enabled', 'disabled'), result)
                    if fault not in ('refused', 'target-drift'):
                        self.assertIn('switch:3104:enabled:enabled', result[4])
                        self.assertLess(result[4].index('switch:3104:'), result[4].index('disable:3105'))
            result = self.exercise(mode, 'smoke', initial='enabled')
            self.assertEqual(result[:4], (1, '3104', 'enabled', 'enabled'), result)
            self.assertNotIn('disable:3105', result[4])
            adopted = self.exercise(mode, 'smoke', source='disabled')
            self.assertEqual(adopted[:4], (1, '3104', 'disabled', 'disabled'), adopted)
            self.assertIn('switch:3104:enabled:enabled', adopted[4])

    def test_legacy_boot_configuration_follows_the_verified_target(self):
        for fault, rc in [('legacy-success', 0), ('legacy-refused', 1)]:
            with self.subTest(fault=fault):
                result = self.exercise('rollback', fault)
                self.assertEqual(result[0], rc, result)
                self.assertNotIn('stop:', result[4])

    def test_rollback_does_not_return_traffic_to_an_unverified_origin(self):
        for fault in ('disable-partial', 'state', 'smoke'):
            for origin in ('offline', 'unhealthy', 'wrong-release', 'wrong-port', 'missing-instance', 'blank-instance'):
                with self.subTest(fault=fault, origin=origin):
                    result = self.exercise('rollback', fault, origin=origin)
                    self.assertEqual(result[:4], (1, '3105', 'enabled', 'enabled'), result)
                    self.assertIn('CRITICAL:', result[5])
                    self.assertNotRegex(result[4], r'(?m)^(stop:|switch:3104:|disable:3105|origin-public:)')

    def test_rollback_uses_the_fresh_origin_instance_only_when_returning(self):
        # The origin may be down. A healthy rollback never depends on it.
        success = self.exercise('rollback', origin='offline')
        self.assertEqual(success[:4], (0, '3105', 'disabled', 'enabled'), success)
        self.assertNotIn('origin-health:', success[4])
        returned = self.exercise('rollback', 'state')
        self.assertEqual(returned[:4], (1, '3104', 'enabled', 'disabled'), returned)
        calls = returned[4]
        self.assertIn('origin-health:ready', calls)
        self.assertIn('origin-public:restarted', calls)
        self.assertLess(calls.index('origin-health:ready'), calls.index('switch:3104:'))
        self.assertLess(calls.index('switch:3104:'), calls.index('origin-public:restarted'))
        mismatch = self.exercise('rollback', 'state', origin='different-public-instance')
        self.assertEqual(mismatch[:4], (1, '3104', 'enabled', 'enabled'), mismatch)
        self.assertIn('CRITICAL:', mismatch[5])
        self.assertNotRegex(mismatch[4], r'(?m)^(stop:|disable:3105)')

    def test_rollback_refuses_an_unidentified_target_before_any_switch(self):
        result = self.exercise('rollback', 'missing-target-instance')
        self.assertEqual(result[:4], (1, '3104', 'enabled', 'disabled'), result)
        self.assertNotRegex(result[4], r'(?m)^(stop:|enable:|disable:|switch:)')

    def test_unverified_routing_never_stops_or_disables_a_possible_live_slot(self):
        for mode in ('deploy', 'rollback'):
            for fault in ('unknown', 'return-failed', 'return-unknown', 'return-smoke', 'rearm-failed'):
                with self.subTest(mode=mode, fault=fault):
                    result = self.exercise(mode, fault)
                    self.assertEqual(result[0], 1, result)
                    self.assertEqual(result[3], 'enabled', result)
                    self.assertIn('CRITICAL:', result[5])
                    self.assertNotIn('stop:', result[4])
                    self.assertNotIn('disable:3105', result[4])
                    if fault == 'rearm-failed':
                        self.assertNotIn('switch:3104:', result[4])
                        self.assertEqual(result[1], '3105')
                        self.assertIn('cannot ensure boot on :3104', result[5])
                    else:
                        self.assertEqual(result[2], 'enabled', result)



if __name__ == '__main__':
    unittest.main()
