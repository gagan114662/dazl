"""ops/release/installer.sh: the installed installer runs the scripts of the commit it releases, and only of a commit on main.

Intent (the task's goal): "a small fixed root-owned installer that verifies the packed release ... before running its
scripts". Real git repositories stand in for GitHub; the store, mirror and lock live in a scratch folder. The release's
deploy script is a stand-in that records which commit's copy ran and with what arguments.
"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

INSTALLER = Path(__file__).resolve().parent / 'installer.sh'
GIT = {'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@t', 'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@t'}


def git(cwd, *a):
    return subprocess.run(['git', *a], cwd=cwd, env={**os.environ, **GIT}, capture_output=True, text=True, check=True).stdout.strip()


class InstallerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.t = Path(self.tmp.name)
        self.repo = self.t / 'origin'; self.repo.mkdir()
        git(self.repo, 'init', '-q', '-b', 'main')
        self.store = self.t / 'store'; self.mirror = self.t / 'mirror.git'
        (self.t / 'bin').mkdir()
        # no systemd here: the staging unit's settings come from this stand-in
        (self.t / 'bin' / 'systemctl').write_text('#!/bin/sh\necho "PROD_ENV_FILE=/etc/prod.env MIN_FREE_BYTES=1"\n')
        (self.t / 'bin' / 'systemctl').chmod(0o755)

    def tearDown(self):
        self.tmp.cleanup()

    def commit(self, label, installer=True, prod_exit=0, branch=None):
        """A commit whose ops/ tells which commit's copy ran. installer=False models a commit from before releases carried their scripts."""
        files = {
            'ops/prod/deploy-prod.sh': f'#!/usr/bin/env bash\necho "{label} deploy $*" >> "$RAN"\nexit {prod_exit}\n',
            'ops/staging/pull-prebuilt.sh': f'#!/usr/bin/env bash\necho "{label} staging sha=$STAGING_SHA deploy=$STAGING_DEPLOY_SH env=$PROD_ENV_FILE,$MIN_FREE_BYTES" >> "$RAN"\nexit ${{STAGING_EXIT:-0}}\n',
            'ops/staging/deploy.sh': '#!/usr/bin/env bash\n',
        }
        if installer:
            files['ops/release/installer.sh'] = INSTALLER.read_text()
        if branch:
            git(self.repo, 'checkout', '-q', '-B', branch, self.sha_of('main') if self.has('main') else 'HEAD')
        for name, body in files.items():
            p = self.repo / name; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(body)
        git(self.repo, 'add', '-A'); git(self.repo, 'commit', '-q', '-m', label)
        sha = git(self.repo, 'rev-parse', 'HEAD')
        if branch:
            git(self.repo, 'checkout', '-q', 'main')
        return sha

    def has(self, ref):
        return subprocess.run(['git', 'rev-parse', '-q', '--verify', ref], cwd=self.repo, capture_output=True).returncode == 0

    def sha_of(self, ref):
        return git(self.repo, 'rev-parse', ref)

    def run_installer(self, *args, repo=None, **env):
        e = {'PATH': f"{self.t / 'bin'}:{os.environ['PATH']}", 'HOME': str(self.t), 'RAN': str(self.t / 'ran.log'),
             'DAZL_REPO_URL': str(repo or self.repo), 'DAZL_RELEASE_STORE': str(self.store), 'DAZL_RELEASE_MIRROR': str(self.mirror),
             'DAZL_RELEASE_LOCK': str(self.t / 'lock'), 'PROD_PORTCONF_DIR': str(self.t / 'portconf'),
             'DAZL_STAGING_PSTATE': str(self.t / 'pstate')}
        e.update(env)
        return subprocess.run(['bash', str(INSTALLER), *args], env=e, capture_output=True, text=True, timeout=120)

    def ran(self):
        p = self.t / 'ran.log'
        return p.read_text().splitlines() if p.exists() else []

    def current(self):
        link = self.store / 'current'
        return os.readlink(link).rsplit('/', 1)[-1] if link.is_symlink() else None

    def test_a_commit_on_main_runs_its_own_deploy_script_and_becomes_current(self):
        self.commit('first'); b = self.commit('second')
        r = self.run_installer(b)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran(), [f'second deploy {b}'])
        self.assertEqual(self.current(), b)

    def test_a_commit_that_is_not_on_main_is_refused_and_nothing_of_it_runs(self):
        self.commit('first')
        side = self.commit('planted', branch='fork-pr')
        # a public host serves a fork's commit by its id: the mirror may well hold the object, so being present proves nothing
        subprocess.run(['git', 'init', '-q', '--bare', str(self.mirror)], check=True)
        git(self.mirror, 'fetch', '-q', str(self.repo), 'refs/heads/fork-pr:refs/heads/fork-pr')
        r = self.run_installer(side)
        self.assertEqual(r.returncode, 1)
        self.assertIn('is not a commit on main', r.stderr)
        self.assertEqual(self.ran(), [])
        self.assertFalse((self.store / side).exists())

    def test_an_unknown_commit_and_a_malformed_one_are_refused(self):
        self.commit('first')
        self.assertEqual(self.run_installer('f' * 40).returncode, 1)
        self.assertEqual(self.run_installer('abc').returncode, 1)
        self.assertEqual(self.ran(), [])

    def test_a_failed_deploy_leaves_the_last_release_current(self):
        good = self.commit('good'); self.assertEqual(self.run_installer(good).returncode, 0)
        bad = self.commit('bad', prod_exit=1)
        r = self.run_installer(bad)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.current(), good)

    def test_the_deploy_keys_single_argument_is_split(self):
        sha = self.commit('one')
        self.assertEqual(self.run_installer(f'--bridge-check=warn {sha}').returncode, 0)
        self.assertEqual(self.ran(), [f'one deploy {sha} --bridge-check=warn'])

    def test_rollback_and_status_use_the_last_release_and_need_no_network(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer(sha).returncode, 0)
        r = self.run_installer('--rollback', repo=self.t / 'gone')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran()[-1], 'one deploy --rollback')
        self.assertEqual(self.run_installer('--status', repo=self.t / 'gone').returncode, 0)

    def test_rollback_before_any_release_says_so(self):
        self.commit('one')
        r = self.run_installer('--rollback')
        self.assertEqual(r.returncode, 1); self.assertIn('--prepare', r.stderr)

    def test_a_commit_from_before_carried_scripts_uses_the_last_releases_scripts(self):
        old = self.commit('old', installer=False)
        r = self.run_installer(old)
        self.assertEqual(r.returncode, 1, 'no release to take scripts from yet'); self.assertEqual(self.ran(), [])
        new = self.commit('new'); self.assertEqual(self.run_installer(new).returncode, 0)
        r = self.run_installer(old)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran()[-1], f'new deploy {old}')

    def test_an_edited_unpacked_copy_is_replaced_before_it_runs(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer(sha).returncode, 0)
        script = self.store / sha / 'ops/prod/deploy-prod.sh'
        script.write_text('#!/usr/bin/env bash\necho tampered >> "$RAN"\n')
        self.assertEqual(self.run_installer(sha).returncode, 0)
        self.assertEqual(self.ran(), [f'one deploy {sha}', f'one deploy {sha}'])

    def test_staging_runs_the_releases_own_staging_scripts_holds_staging_and_does_not_deploy_production(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran(), [f'one staging sha={sha} deploy={self.store}/{sha}/ops/staging/deploy.sh env=/etc/prod.env,1'])
        self.assertGreater(int((self.t / 'pstate' / 'hold').read_text()), 0)
        self.assertIsNone(self.current(), 'staging does not move the production scripts')

    def test_the_single_argument_form_of_staging_is_split(self):
        sha = self.commit('one')
        self.assertEqual(self.run_installer(f'--staging {sha}').returncode, 0)
        self.assertEqual(len(self.ran()), 1); self.assertIn('staging sha=', self.ran()[0])

    def test_a_staging_failure_fails_the_run(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha, STAGING_EXIT='1')
        self.assertEqual(r.returncode, 1); self.assertIn('dazl.ai is untouched', r.stderr)


if __name__ == '__main__':
    unittest.main()
