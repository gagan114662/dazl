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

# sha256 of the files installed on the box, copied 2026-11-13 (~/work/verify/guard/box-*.sh)
PINNED = {
    # #1116 acceptance 2: deploy-prod.sh calls check-pages.py in its local (7) and public (9) smoke. NOT YET INSTALLED: these two pins are
    # this PR's files; the box keeps be319e30 until Hermes reviews the diff and installs both (check-installed.sh says so until then).
    # #1089: the release-env mail check. NOT YET INSTALLED: this pin is this PR's file; Hermes installs it (check-installed.sh says so until then).
    # #1116 (headless hydration check): deploy-prod.sh runs check-hydration.mjs after check-pages.py. NOT YET INSTALLED: these two pins are
    # this PR's files; Hermes installs them (check-installed.sh says so until then).
    # GetFoolish/dazl-qa#49: deploy-prod.sh asks the home page's bridge, after the switch and after a rollback, which release its searches
    # reach (check-bridge.py, new). NOT YET INSTALLED: these two pins are this PR's files; the box keeps a562aa3a and has no check-bridge.py
    # until the owner reviews the diff and installs both, AFTER the home page release that answers /live-app (check-installed.sh says so until then).
    # Dec 2026: deploy-prod.sh adopts a live 31xx slot outside the pair (prod on dazl-prod@3181) as the rollback slot. NOT YET INSTALLED: this
    # pin is this PR's file; the box keeps 5c40e3c8 (or older) until the owner installs it (check-installed.sh says so until then).
    # Dec 2026: the deploy key's forced command passes '--bridge-check=warn <sha>' as one argument; deploy-prod.sh splits exactly that
    # shape. NOT YET INSTALLED: this pin is this PR's file; Quest installs it (check-installed.sh says so until then).
    # Dec 2026: the home page's bridge (dazl-next-compat on :3110) is gone, so deploy-prod.sh no longer asks it and check-bridge.py is
    # removed; old releases are pruned down to the live and rollback slots, and /home/ubuntu/dazl-current follows the live release.
    # NOT YET INSTALLED: this pin is this PR's file; Quest installs it and removes check-bridge.py from the box (check-installed.sh says so).
    'deploy-prod.sh': 'f744711adf653decf00d740c7f98c2f227e7ad0ec2032b2000929e39566532a6',
    'check-hydration.mjs': '0b0dd3a6bbc16870c2bdec5619febb8f4399e28a5d0c1ba8743c081d9657aa2e',
    'check-pages.py': 'c496397af58568d92012d816024058dda943f94fb9f8ae680b2eb2ff72aa918b',
    'pull-release.sh': '029301eacd3ab83044e2d6cb58fd8206a8118af6c9cfe236cd0d3ac1e26a88d6',
    # #1463: run-release.sh sets UV_THREADPOOL_SIZE=32 before exec. NOT YET INSTALLED: this pin is this PR's file; the box keeps ea5a8de8
    # until the owner reviews the diff and installs it (check-installed.sh says so until then).
    'run-release.sh': 'eea258663a01027865caa605ee5b799362e12107d763373b37d6a85eb71d66d9',
}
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


class RepoCopiesAreTheBoxCopies(unittest.TestCase):
    def test_each_file_is_the_pinned_box_copy(self):
        for name, want in PINNED.items():
            self.assertEqual(sha(HERE / name), want,
                             f'ops/prod/{name} is not the file installed on the box. If this change is on purpose, review it as a '
                             f'diff, install it, copy the installed file back and update PINNED (docs/NEVER-AGAIN.md #2)')

    def test_the_scripts_are_executable_and_parse(self):
        for name in PINNED:
            self.assertTrue(os.access(HERE / name, os.X_OK), name)
            parse = [sys.executable, '-m', 'py_compile'] if name.endswith('.py') else ['node', '--check'] if name.endswith('.mjs') else ['bash', '-n']   # check-pages.py is Python, check-hydration.mjs JavaScript
            self.assertEqual(subprocess.run([*parse, str(HERE / name)], capture_output=True, text=True).returncode, 0, name)

    def test_the_new_release_is_checked_for_hydration_before_and_after_the_switch(self):
        # #1116 (headless hydration check): statically, as above. The local smoke stops the spare and refuses to switch, and the public smoke after
        # the switch rolls back, when check-hydration.mjs fails; it runs as the app user, fatal by default, never with the proof-only block.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('HYD=$HERE/check-hydration.mjs', src)
        self.assertIn('for f in "$SELF" "$PULL" "$RUNNER" "$PAGES" "$HYD"; do', src)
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

    def test_the_home_pages_bridge_is_no_longer_asked(self):
        # Dec 2026: the home page is this app's own page (web/app/page.tsx); the old bridge on :3110 carries nothing and is down, so a
        # deploy, an auto-rollback and --rollback no longer ask it, and no standing warning is left behind.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertFalse((HERE / 'check-bridge.py').exists())
        for gone in ('check-bridge.py', 'bridge_check', 'BRIDGE_URL', '3110', 'exit 3', 'PROD_BRIDGE_URL'):
            self.assertNotIn(gone, src.replace('# dazl-next-compat on :3110)', ''), gone)
        rb = src[src.index('  --rollback)'):src.index('\nesac\n')]
        self.assertTrue(rb.rstrip().endswith('exit 0 ;;'))

    def test_the_old_bridge_flag_is_still_accepted_and_ignored(self):
        # The deploy workflow and the deploy key's forced command still pass --bridge-check=...; it is still checked for a known value
        # (so a typo is not silently taken) and otherwise ignored.
        src = (HERE / 'deploy-prod.sh').read_text()
        self.assertIn('--bridge-check=*) PROD_BRIDGE_CHECK=${a#--bridge-check=} ;;', src)
        self.assertLess(src.index('--bridge-check=*)'), src.index('PROD_BRIDGE_CHECK must be fatal, warn or off'))
        for arg in ('--bridge-check=nope', '--bridge-check='):
            for argv in ([arg, 'a' * 40], ['a' * 40, arg], ['--rollback', arg]):
                r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), *argv], env={'PATH': os.environ['PATH']}, capture_output=True, text=True, timeout=60)
                self.assertEqual(r.returncode, 1, argv); self.assertIn('PROD_BRIDGE_CHECK must be fatal, warn or off', r.stdout + r.stderr)
        # a good value passes the setting check (the next refusal is the next check's)
        r = subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), '--bridge-check=warn', 'a' * 40], env={'PATH': os.environ['PATH'], 'PROD_HEALTH_MAX_TIME': 'x'},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 1); self.assertIn('PROD_HEALTH_MAX_TIME must be', r.stdout + r.stderr)

    def test_the_flag_and_sha_arriving_as_one_argument_are_split(self):
        # prod-deploy #116: the deploy key's forced command handed "--bridge-check=warn <sha>" over as ONE argument, which failed the value
        # check. That shape (every word a 40-hex sha or --bridge-check=fatal|warn|off) is split; anything else is left as it came.
        sha = 'a' * 40
        def run(*argv, bridge=None):
            env = {'PATH': os.environ['PATH'], 'PROD_HEALTH_MAX_TIME': 'x', **({'PROD_BRIDGE_CHECK': bridge} if bridge else {})}
            return subprocess.run(['bash', str(HERE / 'deploy-prod.sh'), *argv], env=env, capture_output=True, text=True, timeout=60)
        # PROD_BRIDGE_CHECK=nope in the environment fails the value check unless the flag was split out and overrode it: so these pass
        # that check only when split
        for one in (f'--bridge-check=warn {sha}', f'{sha} --bridge-check=warn', f'--bridge-check=off  {sha}', f'--bridge-check=fatal\t{sha}'):
            r = run(one, bridge='nope')
            self.assertEqual(r.returncode, 1, one); self.assertIn('PROD_HEALTH_MAX_TIME must be', r.stdout + r.stderr, one)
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
        self.assertIn('        run: ssh -i ~/.ssh/id_deploy -o BatchMode=yes "$U@$H" "$CMD $SHA"\n', step)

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
        # Quest, Dec 14: the disk was 89% full with old releases. Step 10 keeps the new and the previous release, and a release named in a
        # port file only while that port's unit is still running; a stopped slot's file no longer keeps its folder on disk.
        src = (HERE / 'deploy-prod.sh').read_text()
        step = src[src.index('# --- 10.'):]
        self.assertIn('keep=" $DIR ${LIVE_WEB%/web} "', step)
        self.assertIn('unit_active "$(basename "$c" .conf)" && held=1', step)
        self.assertIn('[ "$held" = 1 ] && { log "keeping $d: a running port uses it"; continue; }', step)
        self.assertLess(step.index('if [ "$PRUNE" = 1 ]'), step.index('point_current "$DIR"'))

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
        for name in PINNED:
            for n, line in enumerate((HERE / name).read_text().splitlines(), 1):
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
            (self.d / name).write_bytes((HERE / name).read_bytes())

    def tearDown(self):
        self.tmp.cleanup()

    def check(self, *args):
        return subprocess.run(['bash', str(HERE / 'check-installed.sh'), *args], capture_output=True, text=True, env={'PATH': os.environ['PATH']})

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
        self.assertIn('pull-release.sh: installed = repo', r.stdout)
        self.assertIn('NOT the reviewed ones', r.stdout)

    def test_a_missing_file_fails(self):
        (self.d / 'run-release.sh').unlink()
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1); self.assertIn('run-release.sh: MISSING', r.stdout)

    def test_a_symlink_in_place_of_a_file_fails(self):
        (self.d / 'pull-release.sh').unlink(); (self.d / 'pull-release.sh').symlink_to(HERE / 'pull-release.sh')
        r = self.check(str(self.d))
        self.assertEqual(r.returncode, 1); self.assertIn('pull-release.sh: MISSING', r.stdout)

    def test_a_missing_directory_and_extra_arguments_fail(self):
        self.assertEqual(self.check(str(self.d / 'nope')).returncode, 1)
        self.assertEqual(self.check(str(self.d), 'extra').returncode, 2)

    def test_it_changes_nothing(self):
        before = {n: sha(self.d / n) for n in PINNED}
        self.check(str(self.d))
        self.assertEqual({n: sha(self.d / n) for n in PINNED}, before)
        self.assertEqual(sorted(p.name for p in self.d.iterdir()), sorted(PINNED))


STUBS = {k: V1_STUBS[k] for k in ('curl', 'git')}
STUBS.update({
    # ss -l -t -n -p -H "sport = :PORT" (v2's argument style): one line per fake listener (port file -> pid)
    'ss': '#!/usr/bin/env bash\nwant=; for a in "$@"; do case "$a" in "sport = :"*) want=${a##*:};; esac; done\nfor f in "$FAKE_T"/listen/*; do [ -f "$f" ] || continue; p=${f##*/}; [ -z "$want" ] || [ "$want" = "$p" ] || continue; echo "LISTEN 0 511 *:$p *:* users:((\\"node\\",pid=$(cat "$f"),fd=20))"; done\n',
    # root ownership as the box has it: `stat -c '%u %a'` reports uid FAKE_OWNER (default 0) for any path, every other form is real
    'stat': '#!/usr/bin/env bash\nif [ "${1:-}" = -c ] && [ "${2:-}" = "%u %a" ]; then out=$(/usr/bin/stat "$@") || exit $?; echo "${FAKE_OWNER:-0} ${out#* }"; exit 0; fi\nexec /usr/bin/stat "$@"\n',
    'systemctl': '#!/usr/bin/env bash\necho "$*" >> "$FAKE_T/systemctl.log"\nif [ "$1 $2 $3" = "is-active --quiet dazl-prod@3104.service" ] || [ "$1" = show ]; then exit 0; fi\nexit 0\n',
    'caddy': '#!/usr/bin/env bash\nexit 0\n',
    'sudo': '#!/usr/bin/env bash\necho "$*" >> "$FAKE_T/sudo.log"\nexit 1\n',
})


class V2Refusals(unittest.TestCase):
    """deploy-prod.sh v2 as installed: root-owned scripts in one directory, stand-ins for the host, a live release on :3104."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); T = self.t = Path(self.tmp.name)
        for d in ('bin', 'lib', 'ops', 'portconf', 'rel', 'health', 'listen', 'data'):
            (T / d).mkdir()
        (T / 'lib').chmod(0o755)
        for name in PINNED:
            (T / 'lib' / name).write_bytes((HERE / name).read_bytes()); (T / 'lib' / name).chmod(0o755)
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
             'PROD_DB': str(T / 'data' / 'prod.db'), 'PROD_RELEASE_ROOT': str(T / 'rel'), 'PROD_BACKUP_DIR': str(T / 'backups'),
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

    def test_status_is_read_only(self):
        r = self.run_deploy('--status')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('live port (Caddy dazl.ai, www.dazl.ai): 3104', r.stdout)
        self.assertIn(f'health=[{A} -]', r.stdout)
        self.assertNotRegex(self.log('systemctl.log'), r'\b(start|stop|enable|disable|reload)\b')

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
            r = self.run_deploy('--rollback', PROD_SMOKE_PATHS='/ok', PROD_BRIDGE_CHECK='off', PROD_ENABLE_AT_BOOT='1')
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


if __name__ == '__main__':
    unittest.main()
