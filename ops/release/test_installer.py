"""ops/release/installer.sh: the installed installer runs the scripts of the commit it releases, and only of a commit on main.

Intent (the task's goal): "a small fixed root-owned installer that verifies the packed release ... before running its
scripts". Real git repositories stand in for GitHub; the store, mirror and lock live in a scratch folder. The release's
deploy script is a stand-in that records which commit's copy ran and with what arguments.
"""
import os
import re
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
        # `start` stands for the unit running pull-prebuilt.sh: it takes the request file the installer wrote
        (self.t / 'bin' / 'systemctl').write_text('''#!/bin/sh
P=$STUB_PSTATE
case "$1" in
  show) echo "PROD_ENV_FILE=/etc/prod.env STAGING_PREBUILT_STATE=$P" ;;
  start) read sha dep att < "$P/want" || exit 1; rm -f "$P/want"
         [ "$STUB_HANG" != own ] || echo "$(( $(date +%s) + 3600 )) $sha $att" > "$P/hold"
         [ -z "$STUB_HANG" ] || sleep 20
         echo "staging sha=$sha deploy=$dep" >> "$RAN"
         [ "${STAGING_EXIT:-0}" = 0 ] || exit 1
         printf "%s000000000000000000000000\n" "$sha" > "$P/manifest-$sha.sha256"
         echo "$(( $(date +%s) + 3600 )) $sha $att" > "$P/hold"
         [ -n "$STUB_NOLIVE" ] || echo "$sha $(cat "$P/manifest-$sha.sha256") $att $(cat "$dep" "$(dirname "$dep")/pull-prebuilt.sh" | sha256sum | cut -c1-64)" > "$P/live" ;;
  stop) echo "stop $2 hold=$([ -e "$P/hold" ] && echo kept || echo gone)" >> "$RAN" ;;
esac
''')
        (self.t / 'bin' / 'systemctl').chmod(0o755)
        # the published production build manifest: `curl -o FILE` gets MANIFEST_BODY, or a 404 when none is published
        (self.t / 'bin' / 'curl').write_text('''#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" != -o ] || out=$2; shift; done
[ -n "${MANIFEST_BODY+x}" ] || { echo 404; exit 0; }
printf '%s' "$MANIFEST_BODY" > "$out"; echo 200
''')
        (self.t / 'bin' / 'curl').chmod(0o755)

    def tearDown(self):
        self.tmp.cleanup()

    def commit(self, label, installer=True, prod_exit=0, branch=None):
        """A commit whose ops/ tells which commit's copy ran. installer=False models a commit from before releases carried their scripts."""
        files = {
            'ops/prod/deploy-prod.sh': f'#!/usr/bin/env bash\necho "{label} deploy $*" >> "$RAN"\necho "$PROD_EXPECT_MANIFEST_SHA256" > "$RAN.expect"\nexit {prod_exit}\n',
            'ops/staging/pull-prebuilt.sh': f'#!/usr/bin/env bash\necho "{label} staging sha=$STAGING_SHA deploy=$STAGING_DEPLOY_SH env=$PROD_ENV_FILE,$MIN_FREE_BYTES" >> "$RAN"\nexit ${{STAGING_EXIT:-0}}\n',
            'ops/staging/deploy.sh': '#!/usr/bin/env bash\n',
            'ops/acceptance/batch.json': '[{"issue": 1, "check": "one.sh"}]\n',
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

    def run_installer(self, *args, repo=None, checks='ops/acceptance/batch.json', attempt=None, **env):
        # every step of a release names the same check list, as the workflow does
        if checks and args and args[0] not in ('--unhold', '--rollback', '--status', '--stop-port', '--prepare') and not args[0].startswith('--prepare'):
            args = (*args[:-1], f'{args[-1]} --checks={checks}') if len(args) == 1 and ' ' in args[0] else (*args, f'--checks={checks}')
        e = {'PATH': f"{self.t / 'bin'}:{os.environ['PATH']}", 'HOME': str(self.t), 'RAN': str(self.t / 'ran.log'),
             'DAZL_REPO_URL': str(repo or self.repo), 'DAZL_RELEASE_STORE': str(self.store), 'DAZL_RELEASE_MIRROR': str(self.mirror),
             'DAZL_RELEASE_LOCK': str(self.t / 'lock'), 'PROD_PORTCONF_DIR': str(self.t / 'portconf'),
             'DAZL_STAGING_PSTATE': str(self.t / 'pstate'), 'STUB_PSTATE': str(self.t / 'pstate'), 'MANIFEST_BODY': '{"build": "A"}'}
        e.update(env)
        attempt = getattr(self, 'attempt', None) if attempt is None else attempt
        if attempt and args and args[0] != '--staging' and not args[0].startswith(('--prepare', '--rollback', '--status', '--stop-port')):
            args = (*args[:-1], f'{args[-1]} --attempt={attempt}') if len(args) == 1 and ' ' in args[0] else (*args, f'--attempt={attempt}')
        r = subprocess.run(['bash', str(INSTALLER), *args], env=e, capture_output=True, text=True, timeout=120)
        m = re.search(r'^attempt=([0-9a-f-]{36})$', r.stdout, re.M)
        if m and '--staging' in args[0]: self.attempt = m.group(1)
        return r

    def release(self, sha, *flags):
        """What the workflow does: staging, its checks (recorded by --staged), then production. Returns the production run."""
        for step in (('--staging', sha), ('--staged', sha)):
            r = self.run_installer(*step)
            self.assertEqual(r.returncode, 0, r.stderr)
        return self.run_installer(*flags, sha)

    def ran(self):
        p = self.t / 'ran.log'
        return p.read_text().splitlines() if p.exists() else []

    def current(self):
        link = self.store / 'current'
        return os.readlink(link).rsplit('/', 1)[-1] if link.is_symlink() else None

    def test_a_commit_on_main_runs_its_own_deploy_script_and_becomes_current(self):
        self.commit('first'); b = self.commit('second')
        r = self.release(b)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran()[-1], f'second deploy {b}')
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
        good = self.commit('good'); self.assertEqual(self.release(good).returncode, 0)
        bad = self.commit('bad', prod_exit=1)
        r = self.release(bad)
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.current(), good)

    def test_the_deploy_keys_single_argument_is_split(self):
        sha = self.commit('one')
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(f'{step} {sha}').returncode, 0)
        self.assertEqual(self.run_installer(f'--bridge-check=warn {sha}').returncode, 0)
        self.assertEqual(self.ran()[-1], f'one deploy {sha} --bridge-check=warn')

    def test_rollback_and_status_use_the_last_release_and_need_no_network(self):
        sha = self.commit('one'); self.assertEqual(self.release(sha).returncode, 0)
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
        new = self.commit('new'); self.assertEqual(self.release(new).returncode, 0)
        r = self.release(old)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran()[-1], f'new deploy {old}')

    # Intent (review, seal the scripts that run): the pass names the bundle that runs the deploy, so an old commit checked with one
    # release's scripts is not promoted with another's.
    def test_an_old_commit_checked_with_one_releases_scripts_is_not_promoted_with_anothers(self):
        old = self.commit('old', installer=False)
        one = self.commit('one'); self.assertEqual(self.release(one).returncode, 0)
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, old).returncode, 0)
        two = self.commit('two'); self.assertEqual(self.release(two).returncode, 0)
        r = self.run_installer(old)
        self.assertEqual(r.returncode, 1); self.assertIn('no current pass', r.stderr)
        self.assertNotIn(f'two deploy {old}', self.ran())

    def test_an_edited_unpacked_copy_is_replaced_before_it_runs(self):
        sha = self.commit('one'); self.assertEqual(self.release(sha).returncode, 0)
        script = self.store / sha / 'ops/prod/deploy-prod.sh'
        script.write_text('#!/usr/bin/env bash\necho tampered >> "$RAN"\n')
        self.assertEqual(self.release(sha).returncode, 0)
        self.assertEqual([l for l in self.ran() if 'deploy' in l and 'staging' not in l], [f'one deploy {sha}', f'one deploy {sha}'])

    def test_staging_asks_the_staging_unit_to_deploy_this_commit_with_the_releases_own_script_and_does_not_deploy_production(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran(), [f'staging sha={sha} deploy={self.store}/{sha}/ops/staging/deploy.sh'])
        self.assertFalse((self.t / 'pstate' / 'want').exists(), 'the request is taken once')
        self.assertIsNone(self.current(), 'staging does not move the production scripts')
        record = (self.store / '.staging' / sha).read_text()
        self.assertIn(f'ops_tree={self.tree_of(sha)}', record)
        self.assertIn(f'staging_manifest={sha}000000000000000000000000', record)

    def test_the_single_argument_form_of_staging_is_split(self):
        sha = self.commit('one')
        self.assertEqual(self.run_installer(f'--staging {sha}').returncode, 0)
        self.assertEqual(len(self.ran()), 1); self.assertIn('staging sha=', self.ran()[0])

    def test_a_staging_failure_fails_the_run_and_leaves_no_record(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha, STAGING_EXIT='1')
        self.assertEqual(r.returncode, 1); self.assertIn('dazl.ai is untouched', r.stderr)
        self.assertFalse((self.store / '.staging' / sha).exists()); self.assertFalse((self.t / 'pstate' / 'want').exists())

    def test_a_staging_run_past_its_allowance_is_stopped(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha, STUB_HANG='own', DAZL_STAGING_RUN_S='1')
        self.assertEqual(r.returncode, 1)
        self.assertIn('stop dazl-staging-prebuilt.service hold=kept', self.ran(), 'the unit is stopped while the hold still stands')

    # Intent (review): the installed entry point itself refuses production without a staging pass of the same commit and scripts.
    def test_production_is_refused_without_a_pass_on_staging(self):
        sha = self.commit('one')
        r = self.run_installer(sha)
        self.assertEqual(r.returncode, 1); self.assertIn('no current pass on staging', r.stderr)
        self.assertEqual(self.ran(), [])
        self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        r = self.run_installer(sha)
        self.assertEqual(r.returncode, 1, 'staging deployed but its checks are not on record'); self.assertEqual(len(self.ran()), 1)

    def test_a_valid_staging_pass_does_not_authorize_another_commit(self):
        # Release review for PR #2429: matching scripts and checks do not make a pass transferable.
        checked = self.commit('checked')
        git(self.repo, 'commit', '-q', '--allow-empty', '-m', 'unchecked')
        unchecked = self.sha_of('HEAD')
        r = self.run_installer('--staging', checked)
        self.assertEqual(r.returncode, 0, r.stderr)
        attempt = self.attempt
        r = self.run_installer('--staged', checked, attempt=attempt)
        self.assertEqual(r.returncode, 0, r.stderr)
        staging_runs = self.ran()

        r = self.run_installer(unchecked, attempt=attempt)
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn(f'{unchecked} has no current pass on staging', r.stderr)
        self.assertEqual(self.ran(), staging_runs)
        self.assertIsNone(self.current())

        r = self.run_installer(checked, attempt=attempt)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.ran()[-1], f'checked deploy {checked}')
        self.assertEqual(self.current(), checked)

    def test_a_pass_is_for_one_release_only(self):
        sha = self.commit('one')
        self.assertEqual(self.release(sha).returncode, 0)
        r = self.run_installer(sha)
        self.assertEqual(r.returncode, 1); self.assertIn('no current pass', r.stderr)

    def test_a_pass_for_other_scripts_or_an_old_pass_is_refused(self):
        sha = self.commit('one')
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, sha).returncode, 0)
        rec = self.store / '.passed' / sha; text = rec.read_text()
        rec.write_text(text.replace(self.tree_of(sha), '0' * 40))
        self.assertEqual(self.run_installer(sha).returncode, 1)
        rec.write_text(text)
        r = self.run_installer(sha, DAZL_PASS_TTL_S='-1')
        self.assertEqual(r.returncode, 1); self.assertIn('no current pass', r.stderr)
        self.assertEqual(self.run_installer(sha).returncode, 0)

    def test_the_checks_cannot_be_recorded_for_a_commit_that_never_reached_staging(self):
        sha = self.commit('one')
        r = self.run_installer('--staged', sha)
        self.assertEqual(r.returncode, 1); self.assertIn('--staging first', r.stderr)

    # Intent (review): cached scripts run as root, so a copy changed or made writable after unpacking is never run.
    def test_a_changed_or_writable_cached_copy_is_not_run_by_rollback_or_status(self):
        sha = self.commit('one'); self.assertEqual(self.release(sha).returncode, 0)
        script = self.store / sha / 'ops/prod/deploy-prod.sh'
        script.write_text('#!/usr/bin/env bash\necho tampered >> "$RAN"\n')
        for mode in ('--rollback', '--status'):
            r = self.run_installer(mode, repo=self.t / 'gone')
            self.assertEqual(r.returncode, 1, mode); self.assertIn('is not what was unpacked', r.stderr)
        self.assertNotIn('tampered', ' '.join(self.ran()))
        self.assertEqual(self.release(sha).returncode, 0, 'a release unpacks afresh')
        script.chmod(0o777)
        r = self.run_installer('--status', repo=self.t / 'gone')
        self.assertEqual(r.returncode, 1); self.assertIn('someone else owns or can write', r.stderr)

    # Intent (review): one successful staging run authorises one promotion; another needs another run.
    def test_a_staging_run_authorises_one_pass_only(self):
        sha = self.commit('one')
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, sha).returncode, 0)
        again = self.run_installer('--staged', sha)
        self.assertEqual(again.returncode, 1, 'the spent staging record cannot issue a second pass')
        self.assertEqual(self.run_installer(sha).returncode, 0)
        self.assertEqual(self.run_installer('--staged', sha).returncode, 1)
        self.assertEqual(self.run_installer(sha).returncode, 1)
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, sha).returncode, 0)
        self.assertEqual(self.run_installer(sha).returncode, 0, 'a new check authorises a new promotion')

    # Intent (review): the hold lasts through the checks and then ends, whichever way they end.
    def hold(self):
        return self.t / 'pstate' / 'hold'

    def hold_of(self, sha, attempt, until='9999999999'):
        self.hold().write_text(f'{until} {sha} {attempt}')

    def test_failed_staging_checks_give_staging_back(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        self.assertEqual(self.run_installer('--unhold', sha, repo=self.t / 'gone').returncode, 0)
        self.assertFalse(self.hold().exists())
        self.assertFalse((self.t / 'store' / '.staging' / sha).exists())

    # Intent (review): cleanup belongs to one attempt; a late cleanup of an older attempt of the same commit leaves the newer one whole.
    def test_a_late_cleanup_of_an_older_attempt_of_the_same_commit_leaves_the_newer_one(self):
        sha = self.commit('one')
        self.assertEqual(self.run_installer('--staging', sha).returncode, 0); old = self.attempt
        self.assertEqual(self.run_installer('--staging', sha).returncode, 0); new = self.attempt
        self.assertNotEqual(old, new)
        self.assertEqual(self.run_installer('--unhold', sha, attempt=old).returncode, 0)
        self.assertTrue(self.hold().exists(), 'the newer attempt keeps its hold')
        self.assertTrue((self.t / 'store' / '.staging' / sha).exists(), 'and its record')
        self.assertEqual(self.run_installer('--staged', sha, attempt=old).returncode, 1, 'the older attempt certifies nothing')
        self.assertEqual(self.run_installer('--staged', sha, attempt=new).returncode, 0)

    def test_an_expired_or_foreign_hold_or_a_missing_receipt_gives_no_pass(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        self.hold_of(sha, 'f' * 8 + '-' + 'f' * 27)
        self.assertEqual(self.run_installer('--staged', sha).returncode, 1)
        self.hold_of(sha, self.attempt, until='1')
        self.assertEqual(self.run_installer('--staged', sha).returncode, 1)
        self.hold_of(sha, self.attempt); (self.t / 'pstate' / 'live').unlink()
        self.assertEqual(self.run_installer('--staged', sha).returncode, 1, 'a switch that stopped half way leaves no receipt')

    def test_a_promotion_shortens_the_hold_and_a_failed_one_gives_staging_back(self):
        import time
        good = self.commit('good')
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, good).returncode, 0)
        self.assertEqual(self.run_installer(good, DAZL_HOLD_AFTER_SWITCH_S='100').returncode, 0)
        self.assertLess(int(self.hold().read_text().split()[0]), int(time.time()) + 200)
        bad = self.commit('bad', prod_exit=1)
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, bad).returncode, 0)
        self.assertEqual(self.run_installer(bad).returncode, 1)
        self.assertFalse(self.hold().exists())

    # Intent (review, seal the scripts that run): the receipt names the scripts that put the build on staging; other scripts give no pass.
    def test_a_build_put_live_by_other_scripts_gives_no_pass(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        live = self.t / 'pstate' / 'live'; f = live.read_text().split()
        live.write_text(' '.join([*f[:3], '0' * 64]) + '\n')
        self.assertEqual(self.run_installer('--staged', sha).returncode, 1)



    # Intent (review, bind the release pack): a pass names both builds, the exact check list and the unpacked scripts; a changed or
    # unknown one is refused.
    def test_production_gets_the_build_manifest_staging_was_checked_against(self):
        import hashlib
        sha = self.commit('one')
        self.assertEqual(self.release(sha).returncode, 0)
        self.assertEqual((self.t / 'ran.log.expect').read_text().strip(), hashlib.sha256(b'{"build": "A"}').hexdigest())

    def test_a_commit_with_no_published_production_build_is_not_released_to_staging(self):
        sha = self.commit('one')
        (self.t / 'bin' / 'curl').write_text('#!/bin/sh\necho 404\n'); (self.t / 'bin' / 'curl').chmod(0o755)
        r = self.run_installer('--staging', sha)
        self.assertEqual(r.returncode, 1); self.assertIn('no production build is published', r.stderr)
        self.assertEqual(self.ran(), [], 'staging was not touched')

    def test_a_failed_staging_start_leaves_another_attempts_hold(self):
        sha = self.commit('one'); (self.t / 'pstate').mkdir()
        other = f'{int(__import__("time").time()) + 600} {sha} 99999999-9999-4999-8999-999999999999'
        (self.t / 'pstate' / 'hold').write_text(other + '\n')
        r = self.run_installer('--staging', sha, STAGING_EXIT='1')
        self.assertEqual(r.returncode, 1)
        self.assertEqual((self.t / 'pstate' / 'hold').read_text().strip(), other)

    def test_a_timed_out_start_does_not_stop_the_unit_while_another_attempt_holds_it(self):
        sha = self.commit('one'); (self.t / 'pstate').mkdir()
        (self.t / 'pstate' / 'hold').write_text(f'{int(__import__("time").time()) + 600} {sha} 99999999-9999-4999-8999-999999999999\n')
        r = self.run_installer('--staging', sha, STUB_HANG='1', DAZL_STAGING_RUN_S='1')
        self.assertEqual(r.returncode, 1)
        self.assertIn('exit 124', r.stderr, 'the start reached its timeout')
        self.assertNotIn(f'stop ', (self.t / 'ran.log').read_text() if (self.t / 'ran.log').exists() else '')

    def test_staging_that_does_not_name_its_build_gives_no_pass(self):
        sha = self.commit('one')
        (self.t / 'bin' / 'systemctl').write_text(((self.t / 'bin' / 'systemctl').read_text()).replace('printf', 'true'))
        r = self.run_installer('--staging', sha)
        self.assertEqual(r.returncode, 1); self.assertIn('did not report which build', r.stderr)
        self.assertFalse((self.store / '.staging' / sha).exists())

    def test_a_pass_is_for_the_check_list_it_was_recorded_with(self):
        sha = self.commit('one')
        self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        r = self.run_installer('--staged', sha, checks='ops/staging/deploy.sh')
        self.assertEqual(r.returncode, 1)
        self.assertEqual(self.run_installer('--staged', sha, checks='ops/acceptance/batch.json').returncode, 0)
        r = self.run_installer(sha, checks='ops/staging/deploy.sh')
        self.assertEqual(r.returncode, 1); self.assertIn('no current pass', r.stderr)
        self.assertEqual(self.ran(), [f'staging sha={sha} deploy={self.store}/{sha}/ops/staging/deploy.sh'])

    def test_a_check_list_outside_the_release_or_unnamed_is_refused(self):
        sha = self.commit('one')
        for bad in ('ops/nothing.json', '../x', '/etc/passwd'):
            self.assertEqual(self.run_installer('--staging', sha, checks=bad).returncode, 1, bad)
        self.assertEqual(self.run_installer('--staging', sha, checks=None).returncode, 1)
        self.assertEqual(self.ran(), [])

    def test_unpacked_scripts_changed_after_staging_are_not_run_for_production(self):
        sha = self.commit('one')
        for step in ('--staging', '--staged'): self.assertEqual(self.run_installer(step, sha).returncode, 0)
        (self.store / sha / 'ops' / 'staging' / 'extra.sh').write_text('echo planted\n')
        r = self.run_installer(sha)
        self.assertEqual(r.returncode, 0, 'a fresh unpack replaces a planted copy before the pass is read')
        self.assertFalse((self.store / sha / 'ops' / 'staging' / 'extra.sh').exists())

    # Intent (review): a failed staging check retires its own record, so a later --staged cannot certify it.
    def test_a_failed_check_leaves_no_record_that_could_be_certified(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        self.assertEqual(self.run_installer('--unhold', sha).returncode, 0)
        r = self.run_installer('--staged', sha)
        self.assertEqual(r.returncode, 1); self.assertIn('run --staging first', r.stderr)

    def tree_of(self, sha):
        return git(self.repo, 'rev-parse', f'{sha}:ops')

    # Intent (review, staging pass matches the live build): staging replaced or never confirmed between the steps gives no pass and no promotion.
    def test_a_staging_that_moved_on_after_the_run_certifies_and_promotes_nothing(self):
        sha = self.commit('one'); self.assertEqual(self.run_installer('--staging', sha).returncode, 0)
        (self.t / 'pstate' / 'live').write_text('f' * 40 + ' ' + '0' * 64 + '\n')
        r = self.run_installer('--staged', sha); self.assertNotEqual(r.returncode, 0); self.assertIn('no longer serves', r.stderr + r.stdout)
        sha2 = self.commit('two'); self.assertEqual(self.run_installer('--staging', sha2).returncode, 0)
        self.assertEqual(self.run_installer('--staged', sha2).returncode, 0)
        (self.t / 'pstate' / 'live').write_text('f' * 40 + ' ' + '0' * 64 + '\n')
        self.assertNotEqual(self.run_installer(sha2).returncode, 0)
        self.assertNotIn('deploy', ' '.join(l for l in self.ran() if l.startswith('two')))


    def test_a_run_that_never_made_the_commit_live_records_no_build(self):
        sha = self.commit('one')
        r = self.run_installer('--staging', sha, STUB_NOLIVE='1'); self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.store / '.staging' / sha).exists())


if __name__ == '__main__':
    unittest.main()
