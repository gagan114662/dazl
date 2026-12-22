#!/usr/bin/env python3
"""#1083: the production app runs under a supervised, unprivileged systemd unit (ops/prod/dazl-prod@.service).

No systemd here: the unit file is read as text and checked against what deploy-prod.sh and run-release.sh expect of it,
and check-installed.sh is run against copies in a temporary directory.

  python3 -m unittest discover -s ops/prod -p 'test_prod_unit.py'
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
UNIT = HERE / 'dazl-prod@.service'
# the hand-installed files, by their name on the box (the installer is installed as deploy-prod.sh)
SCRIPTS = {'deploy-prod.sh': HERE.parent / 'release' / 'installer.sh', 'run-release.sh': HERE / 'run-release.sh'}


def unit_settings():
    """{section: {key: [values]}} of the unit file (comments and blank lines dropped)."""
    out, section = {}, None
    for line in UNIT.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        m = re.fullmatch(r'\[(\w+)\]', line)
        if m:
            section = out.setdefault(m.group(1), {})
            continue
        key, _, value = line.partition('=')
        section.setdefault(key.strip(), []).append(value.strip())
    return out


class TheUnitTemplate(unittest.TestCase):
    def setUp(self):
        self.u = unit_settings()
        self.deploy = (HERE / 'deploy-prod.sh').read_text()

    def test_it_runs_as_the_unprivileged_app_user_the_deploy_uses(self):
        user = self.u['Service']['User']
        self.assertEqual(len(user), 1)
        self.assertNotIn(user[0], ('root', '0', ''))
        self.assertIn('APP_USER=${PROD_APP_USER:-%s}' % user[0], self.deploy)
        self.assertEqual(self.u['Service']['NoNewPrivileges'], ['yes'])

    def test_it_always_restarts_and_can_be_enabled_at_boot(self):
        # #1083: a crash, an OOM kill or a clean exit all come back (systemctl stop, the deploy, does not restart it)
        self.assertEqual(self.u['Service']['Restart'], ['always'])
        self.assertTrue(self.u['Service']['RestartSec'][0].isdigit())
        self.assertEqual(self.u['Install']['WantedBy'], ['multi-user.target'])
        # the deploy is what enables the live port's instance at boot and disables the other one
        self.assertIn('systemctl enable --quiet "dazl-prod@$1.service"', self.deploy)

    def test_it_starts_the_reviewed_runner_with_the_port_and_the_release_the_deploy_wrote(self):
        self.assertEqual(self.u['Service']['ExecStart'], ['/usr/local/lib/dazl-prod/run-release.sh %i'])
        self.assertEqual(self.u['Service']['EnvironmentFile'], ['/etc/dazl-prod/ports/%i.conf'])
        self.assertIn('PORTCONF=${PROD_PORTCONF_DIR:-/etc/dazl-prod/ports}', self.deploy)
        self.assertIn('DAZL_RELEASE', (HERE / 'run-release.sh').read_text())
        # the deploy checks that the listener's process is the unit's MainPID: no wrapper may sit in between
        self.assertNotIn('Type', self.u['Service'])
        self.assertTrue(self.u['Service']['MemoryMax'][0].endswith('M'))

    def test_1083_it_is_sandboxed_to_its_own_tree_and_listens_on_loopback_only(self):
        svc = self.u['Service']
        self.assertEqual(svc['User'], ['dazl-prod'])
        self.assertEqual(svc['ProtectSystem'], ['strict'])
        self.assertEqual(svc['ProtectHome'], ['yes'])
        self.assertEqual(svc['PrivateTmp'], ['yes'])
        self.assertEqual(svc['ReadWritePaths'], ['/srv/dazl-prod /var/lib/dazl-ledger'])
        # everything the deploy and the app write lives under the writable tree
        for k in ('DB', 'RELEASE_ROOT', 'RUN_ENV'):
            line = next(l for l in self.deploy.splitlines() if l.startswith(k + '=${PROD_'))
            self.assertIn('/srv/dazl-prod', line, line)
        self.assertNotIn('/home/', svc['Environment'][-1])
        runner = (HERE / 'run-release.sh').read_text()
        self.assertRegex(runner, r'exec \./node_modules/\.bin/next start -p "\$PORT_ARG" -H 127\.0\.0\.1\n')

    # Intent (review): the migration's last health read must fail when the request or the judge fails, or names no commit.
    def test_1083_the_final_health_read_fails_unless_the_judge_names_a_commit(self):
        owner = HERE.parent / 'owner'
        text = (owner / 'migrate-prod-app-user-1083.sh').read_text()
        func = text[text.index('public_healthy() {'):].split('\n', 1)[0]
        for judge, curl_rc, want in (('echo "%s x"' % ('a' * 40), 0, 0), ('echo "- -"', 0, 1), ('true', 0, 1), ('exit 1', 0, 1), ('echo "%s x"' % ('a' * 40), 22, 1)):
            with tempfile.TemporaryDirectory() as d:
                (Path(d) / 'curl').write_text(f'#!/bin/sh\necho body\nexit {curl_rc}\n'); (Path(d) / 'curl').chmod(0o755)
                (Path(d) / 'node').write_text(f'#!/bin/sh\ncat >/dev/null\n{judge}\n'); (Path(d) / 'node').chmod(0o755)
                r = subprocess.run(['bash', '-c', f'set -o pipefail; HERE=/x; {func}; public_healthy'], stdin=subprocess.DEVNULL, env={**os.environ, 'PATH': f'{d}:{os.environ["PATH"]}'})
                self.assertEqual(r.returncode, want, (judge, curl_rc))

    def test_1083_the_key_swap_writes_through_the_link_the_migration_leaves(self):
        owner = HERE.parent / 'owner'
        self.assertIn('run ln -s "$NEW/dazl-pr16-run.env" "$OLD/dazl-pr16-run.env"', (owner / 'migrate-prod-app-user-1083.sh').read_text())
        script = (owner / 'swap-anthropic-key.sh').read_text()
        swap = script.split("<<'PY' || exit 1\n", 1)[1].split('\nPY\n', 1)[0]
        with tempfile.TemporaryDirectory() as d:
            real, link = Path(d, 'real.env'), Path(d, 'old.env')
            real.write_text('DAZL_TRIAL_ANTHROPIC_KEY="old-key-0001"\nOTHER=1\n')
            link.symlink_to(real)
            r = subprocess.run([sys.executable, '-c', swap, str(link)], env={**os.environ, 'NEW_KEY': 'new-key-0002'},
                               capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(link.is_symlink())
            self.assertEqual(real.read_text(), 'DAZL_TRIAL_ANTHROPIC_KEY="new-key-0002"\nOTHER=1\n')

    def test_the_readme_gives_the_install_and_the_move_from_a_hand_started_process(self):
        readme = (HERE / 'README.md').read_text()
        section = readme[readme.index('## Supervised process (#1083)'):]
        for needle in ("'ops/prod/dazl-prod@.service' /etc/systemd/system/", 'systemctl daemon-reload', 'deploy-prod.sh --status',
                       '--stop-port', 'check-installed.sh'):
            self.assertIn(needle, section, needle)


@unittest.skipUnless(shutil.which('sha256sum'), 'needs sha256sum')
class CheckInstalledKnowsTheUnit(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.lib, self.units = Path(self.tmp.name) / 'lib', Path(self.tmp.name) / 'units'
        self.lib.mkdir(); self.units.mkdir()
        for name, source in SCRIPTS.items():
            shutil.copy(source, self.lib / name)
        (self.units / UNIT.name).write_bytes(UNIT.read_bytes())

    def tearDown(self):
        self.tmp.cleanup()

    def check(self, unit_dir=None):
        env = {'PATH': os.environ['PATH']}
        if unit_dir is not None:
            env['PROD_UNIT_DIR'] = str(unit_dir)
        return subprocess.run(['bash', str(HERE / 'check-installed.sh'), str(self.lib)], capture_output=True, text=True, env=env)

    def test_the_installed_unit_is_the_repo_copy(self):
        r = self.check(self.units)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('dazl-prod@.service: installed = repo', r.stdout)
        self.assertIn('and the unit template', r.stdout)

    def test_an_edited_or_missing_unit_fails_and_is_named(self):
        with open(self.units / UNIT.name, 'a') as f:
            f.write('User=root\n')
        r = self.check(self.units)
        self.assertEqual(r.returncode, 1)
        self.assertIn('dazl-prod@.service: DIFFERS', r.stdout)
        (self.units / UNIT.name).unlink()
        r = self.check(self.units)
        self.assertEqual(r.returncode, 1)
        self.assertIn('dazl-prod@.service: MISSING', r.stdout)

    def test_a_directory_argument_alone_checks_the_scripts_only(self):
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn('dazl-prod@.service', r.stdout)


if __name__ == '__main__':
    unittest.main()
