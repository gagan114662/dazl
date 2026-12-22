"""The release workflow's order: staging first, its checks, and only then dazl.ai.

Intent (the task's goal): "a release with a deliberately failing check stops on staging and dazl.ai keeps its version". The `run:` text
of .github/workflows/prod-deploy.yml is executed step by step the way Actions does (stop at the first failed step), with stand-ins for
ssh, curl and node that log what they were asked to do. What the checks themselves find is not tested here, only what the workflow does with it.
"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

WORKFLOW = Path(__file__).resolve().parents[2] / '.github' / 'workflows' / 'prod-deploy.yml'
KEY_SWAP = Path(__file__).resolve().parents[1] / 'owner' / 'swap-anthropic-key.sh'
CHECKS = '--checks=ops/acceptance/batches/x.json'
SHA = 'c' * 40
ATTEMPT = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'


def steps():
    out = yaml.safe_load(WORKFLOW.read_text())['jobs']['deploy']['steps']
    first = next(i for i, s in enumerate(out) if s.get('name', '').startswith('Release to staging'))
    return [s for s in out[first:] if 'run' in s and not s.get('name', '').startswith('Close SSH')]


class WorkflowOrder(unittest.TestCase):
    def test_job_timeout_covers_the_slowest_valid_release_path(self):
        job = yaml.safe_load(WORKFLOW.read_text())['jobs']['deploy']
        self.assertGreaterEqual(job['timeout-minutes'], 120, '50-minute staging plus both batches, deploy and cleanup need two hours')

    def test_key_swap_uses_the_installed_health_judge_before_mutating_the_key(self):
        remote = KEY_SWAP.read_text().split('set -u\n', 1)[1]
        self.assertIn('HEALTH_JUDGE=/usr/local/lib/dazl-staging/health-smoke.mjs', remote)
        self.assertIn('node "$HEALTH_JUDGE" --judge ready', remote)
        self.assertNotIn('BASH_SOURCE', remote)
        mutation = remote.index('python3 - "$FILE"')
        for refusal in ('the installed health judge is missing; nothing changed', 'the installed health judge is not root-owned and protected; nothing changed'):
            self.assertLess(remote.index(refusal), mutation, 'the judge must be checked before the key is touched')
        self.assertLess(remote.index('HEALTH_JUDGE='), remote.index(refusal))

    # Intent (review): the role's session lasts an hour and the job two, so Close SSH must run on a fresh session.
    def test_close_ssh_runs_on_a_renewed_aws_session_of_the_same_role(self):
        job = yaml.safe_load(WORKFLOW.read_text())['jobs']['deploy']['steps']
        names = [s.get('name', '') for s in job]
        close = next(i for i, n in enumerate(names) if n.startswith('Close SSH'))
        renew = job[close - 1]
        self.assertLessEqual(renew.get('timeout-minutes', 999), 5, 'renewal must be bounded so cleanup is not delayed')
        opening = next(s for s in job if s.get('name', '').startswith('AWS role for the firewall rule'))
        self.assertTrue(renew['uses'].startswith('aws-actions/configure-aws-credentials@'))
        self.assertEqual(renew['with']['role-to-assume'], opening['with']['role-to-assume'])
        self.assertNotEqual(renew['with']['role-session-name'], opening['with']['role-session-name'])
        self.assertIn('always()', renew['if'])   # the failed-deploy path as well as the successful one
        self.assertIn('PROD_DEPLOY_ROLE_ARN', renew['if'])
        self.assertFalse(renew.get('continue-on-error'), 'a failed renewal must not pass quietly')

    # Intent (review): the remote key-swap shell's health read, run with stand-ins for curl: a transfer that failed after
    # delivering a healthy-looking 200 answer is not healthy.
    def test_key_swap_health_read_needs_a_completed_transfer(self):
        text = KEY_SWAP.read_text().split('set -u\n', 1)[1]
        func = text[text.index('commit_of() {'):text.index('\n}\n', text.index('commit_of() {')) + 3]
        judge = Path(__file__).resolve().parents[1] / 'health-smoke.mjs'
        good = '{"ok":true,"commit":"%s","instance":"0123456789ab"}' % SHA

        def ask(curl_exit):
            with tempfile.TemporaryDirectory() as d:
                curl = Path(d) / 'curl'
                curl.write_text("#!/bin/sh\nprintf '%%s\\n200' '%s'\nexit %d\n" % (good, curl_exit)); curl.chmod(0o755)
                r = subprocess.run(['bash', '-c', 'HEALTH_JUDGE=%s\n%s\ncommit_of 3200' % (judge, func)], capture_output=True, text=True,
                                   env={'PATH': d + ':' + os.environ['PATH']})
                return r.stdout.strip()
        self.assertEqual(ask(0), SHA)    # the matching control: a completed transfer of a healthy answer
        self.assertEqual(ask(18), '')    # partial transfer after the full body and the 200
        self.assertEqual(ask(28), '')

    # Intent (review, hold ends with the checks): SSH is closed before the post-switch steps, so staging's hold after the switch is
    # their time bound plus a margin; a step without a bound, or a longer bound than the hold, would let the timer move staging mid-batch.
    def test_the_hold_after_the_switch_outlasts_the_bounded_post_switch_steps(self):
        import re
        steps_all = yaml.safe_load(WORKFLOW.read_text())['jobs']['deploy']['steps']
        post = [x for x in steps_all if x.get('name', '').startswith(('Deployment smoke', 'Scripted acceptance'))]
        self.assertEqual(len(post), 2)
        self.assertTrue(all('timeout-minutes' in x for x in post), 'each post-switch step is bounded')
        hold = int(re.search(r'DAZL_HOLD_AFTER_SWITCH_S:-(\d+)', (WORKFLOW.parents[2] / 'ops/release/installer.sh').read_text()).group(1))
        self.assertGreater(hold, sum(int(x['timeout-minutes']) for x in post) * 60)

    def play(self, fail=None):
        """Runs the steps; returns (calls the stand-ins logged, name of the step that failed or None)."""
        with tempfile.TemporaryDirectory() as t:
            t = Path(t); (t / 'bin').mkdir(); log = t / 'calls.log'
            (t / 'bin' / 'ssh').write_text('#!/bin/sh\nfor a; do last=$a; done\necho "ssh $last" >> "$LOG"\ncase "$last" in *--staging*) echo "release: staging serves"; echo "attempt=$ATTEMPT_ID";; esac\n')
            (t / 'bin' / 'curl').write_text('#!/bin/sh\necho 200\n')
            (t / 'bin' / 'node').write_text('#!/bin/sh\necho "node $*" >> "$LOG"\ncase "$*" in *"$FAIL"*) [ -n "$FAIL" ] && exit 1;; esac\nexit 0\n')
            (t / 'bin' / 'gh').write_text('#!/bin/sh\necho "[]"\n')
            for n in ('ssh', 'curl', 'node', 'gh'): (t / 'bin' / n).chmod(0o755)
            env = {'PATH': f"{t / 'bin'}:{os.environ['PATH']}", 'LOG': str(log), 'FAIL': fail or '', 'H': 'host', 'U': 'u',
                   'CMD': 'installer', 'SHA': SHA, 'MANIFEST': 'ops/acceptance/batches/x.json',
                   'RUNNER_TEMP': str(t), 'GITHUB_REPOSITORY': 'o/r', 'GITHUB_ENV': str(t / 'env'), 'ATTEMPT_ID': ATTEMPT}
            failed = None
            for s in steps():
                r = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', s['run']], cwd=t, env=env, capture_output=True, text=True)
                if r.returncode != 0:
                    failed = s['name']; break
                if (t / 'env').exists():  # what a step appends to GITHUB_ENV reaches the steps after it
                    env.update(l.split('=', 1) for l in (t / 'env').read_text().splitlines() if '=' in l)
            return (log.read_text().splitlines() if log.exists() else []), failed

    def test_a_good_release_goes_to_staging_then_is_checked_then_goes_live_then_is_checked_again(self):
        calls, failed = self.play()
        self.assertIsNone(failed)
        ssh = [c for c in calls if c.startswith('ssh')]
        self.assertEqual(ssh, [f'ssh installer --staging {SHA} {CHECKS}', f'ssh installer --staged {SHA} {CHECKS} --attempt={ATTEMPT}', f'ssh installer {SHA} {CHECKS} --attempt={ATTEMPT}'])
        batches = [c for c in calls if 'run-batch' in c]
        self.assertEqual([b.split()[3] for b in batches], ['https://staging.dazl.ai', 'https://dazl.ai'])
        self.assertLess(calls.index(ssh[2]), calls.index(batches[1]))
        self.assertLess(calls.index(batches[0]), calls.index(ssh[1]), 'the pass is recorded only after the staging checks')

    def test_a_failing_staging_check_stops_before_production_is_touched(self):
        calls, failed = self.play(fail='run-batch.mjs ops/acceptance/batches/x.json https://staging.dazl.ai')
        self.assertTrue(failed.startswith('Staging checks'))
        self.assertEqual([c for c in calls if c.startswith('ssh')], [f'ssh installer --staging {SHA} {CHECKS}', f'ssh installer --unhold {SHA} --attempt={ATTEMPT}'],
                         'a failed check gives staging back to its timer and nothing reaches production')
        self.assertFalse([c for c in calls if 'https://dazl.ai' in c])

    def test_a_staging_that_does_not_serve_the_commit_stops_before_production_is_touched(self):
        calls, failed = self.play(fail='health-smoke.mjs https://staging.dazl.ai')
        self.assertTrue(failed.startswith('Staging checks'))
        self.assertEqual([c for c in calls if c.startswith('ssh')], [f'ssh installer --staging {SHA} {CHECKS}', f'ssh installer --unhold {SHA} --attempt={ATTEMPT}'])





class StagingPrebuiltConcurrency(unittest.TestCase):
    """Intent (staging runbook): a newer push to main cancels an older build; the publish step is never cancelled mid-upload and same-commit publishers take turns."""

    @classmethod
    def setUpClass(cls):
        path = Path(__file__).resolve().parents[2] / '.github' / 'workflows' / 'staging-prebuilt.yml'
        cls.wf = yaml.safe_load(path.read_text())

    def test_no_workflow_level_group_can_cancel_a_publisher(self):
        self.assertNotIn('concurrency', self.wf)

    def test_successive_main_pushes_share_one_cancelling_build_group(self):
        c = self.wf['jobs']['build']['concurrency']
        self.assertTrue(c['cancel-in-progress'])
        self.assertNotIn('github.sha', c['group'], 'a per-commit key would stop a newer push cancelling an older build')
        self.assertIn('github.ref', c['group'], 'branches and pull requests must not cancel main builds')
        self.assertIn('inputs.sha', c['group'], 'a named rebuild must not cancel the head build')

    @staticmethod
    def admits(cond, event, ref):
        from types import SimpleNamespace
        return bool(eval(cond.replace('&&', ' and ').replace('||', ' or '), {'__builtins__': {}}, {'github': SimpleNamespace(event_name=event, ref=ref)}))

    def test_only_main_runs_that_are_not_pull_requests_can_publish(self):
        cond = self.wf['jobs']['publish']['if']
        main = 'refs/heads/main'
        self.assertTrue(self.admits(cond, 'push', main))
        self.assertTrue(self.admits(cond, 'workflow_dispatch', main))
        for event, ref in (('pull_request', main), ('push', 'refs/heads/other'), ('workflow_dispatch', 'refs/heads/other'), ('pull_request', 'refs/pull/1/merge')):
            self.assertFalse(self.admits(cond, event, ref), (event, ref))

    def test_the_admission_check_rejects_a_loosened_condition_that_keeps_both_predicates(self):
        loose = "github.event_name != 'pull_request' || github.ref == 'refs/heads/main'"
        self.assertTrue(self.admits(loose, 'push', 'refs/heads/other'), 'the control admits the wrong run, so the real condition must be judged by behavior')

    def test_build_and_publish_use_different_groups(self):
        self.assertNotEqual(self.wf['jobs']['build']['concurrency']['group'], self.wf['jobs']['publish']['concurrency']['group'])

    def test_publishers_of_one_commit_serialize_without_cancelling_an_upload(self):
        c = self.wf['jobs']['publish']['concurrency']
        self.assertIs(c['cancel-in-progress'], False)
        self.assertIn('inputs.sha || github.sha', c['group'])


class StagingPrebuiltCheckerGate(unittest.TestCase):
    """Intent (rollback rebuild, plan: release checks stay whole): only an explicit rebuild of a pinned historical commit may omit the fixture artifact checker; a current build without it, or with a failing one, is refused.

    The workflow's own build step text is run in a scratch directory. git and node are small stand-ins that answer from the environment (HEAD, ancestry) or the checker file's content; nothing is built, uploaded or published.
    """

    OLD = 'a' * 40
    TIP = 'b' * 40

    @classmethod
    def setUpClass(cls):
        path = Path(__file__).resolve().parents[2] / '.github' / 'workflows' / 'staging-prebuilt.yml'
        run = next(s for s in yaml.safe_load(path.read_text())['jobs']['build']['steps'] if s.get('name', '').startswith('Install and build'))['run']
        start = run.index('if [[ -f scripts/check-fixture-route-artifact.mjs ]]')
        cls.gate = run[start:run.index('rm -rf .next/cache')]
        cls.packaging = run[start:]
        cls.manifest = next(x for x in yaml.safe_load(path.read_text())['jobs']['build']['steps'] if x.get('name') == 'Manifest')['run']

    def run_gate(self, event, requested, sha, head, ancestor, checker=None):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'bin').mkdir()
            (d / 'bin' / 'git').write_text('#!/bin/bash\n[ "$1" = rev-parse ] && { echo "$FAKE_HEAD"; exit 0; }\n[ "$1" = merge-base ] && exit "$FAKE_ANCESTOR"\nexit 99\n')
            (d / 'bin' / 'node').write_text('#!/bin/bash\nexit "$(cat scripts/check-fixture-route-artifact.mjs)"\n')
            (d / 'web' / 'scripts').mkdir(parents=True)
            if checker is not None:
                (d / 'web' / 'scripts' / 'check-fixture-route-artifact.mjs').write_text(str(checker))
            for f in ('git', 'node'):
                (d / 'bin' / f).chmod(0o755)
            env = {**os.environ, 'PATH': f'{d}/bin:{os.environ["PATH"]}', 'GITHUB_EVENT_NAME': event, 'REQUESTED_SHA': requested, 'SHA': sha,
                   'WORKFLOW_SHA': self.TIP, 'FAKE_HEAD': head, 'FAKE_ANCESTOR': str(ancestor)}
            return subprocess.run(['bash', '-euo', 'pipefail', '-c', self.gate], cwd=d / 'web', env=env, capture_output=True, text=True)

    def test_explicit_historical_rebuild_without_the_checker_is_allowed(self):
        r = self.run_gate('workflow_dispatch', self.OLD, self.OLD, self.OLD, 0)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('Historical rollback rebuild', r.stdout)

    def test_current_build_without_the_checker_is_refused(self):
        for case in (('push', '', self.TIP, self.TIP, 0), ('workflow_dispatch', self.TIP, self.TIP, self.TIP, 0), ('workflow_dispatch', self.OLD, self.OLD, self.OLD, 1),
                     ('workflow_dispatch', self.OLD, self.OLD, self.TIP, 0)):
            r = self.run_gate(*case)
            self.assertNotEqual(r.returncode, 0, case)
            self.assertIn('checker missing', r.stderr)

    def test_a_failing_checker_is_refused_even_for_a_historical_commit(self):
        self.assertNotEqual(self.run_gate('workflow_dispatch', self.OLD, self.OLD, self.OLD, 0, checker=1).returncode, 0)

    def test_a_passing_checker_is_accepted(self):
        self.assertEqual(self.run_gate('push', '', self.TIP, self.TIP, 0, checker=0).returncode, 0)

    def build_and_manifest(self, event, requested, sha, head, ancestor, checker=None):
        """The workflow's gate, packaging and Manifest step text on a scratch tree that holds the files `next build` would leave; nothing is installed, built or published."""
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'bin').mkdir()
            (d / 'bin' / 'git').write_text('#!/bin/bash\n[ "$1" = rev-parse ] && { echo "$FAKE_HEAD"; exit 0; }\n[ "$1" = merge-base ] && exit "$FAKE_ANCESTOR"\nexit 99\n')
            (d / 'bin' / 'node').write_text('#!/bin/bash\n[ "$1" = scripts/check-fixture-route-artifact.mjs ] && exit "$(cat scripts/check-fixture-route-artifact.mjs)"\nexec "$REAL_NODE" "$@"\n')
            for f in ('git', 'node'):
                (d / 'bin' / f).chmod(0o755)
            web = d / 'web'
            (web / 'scripts').mkdir(parents=True)
            (web / '.next' / 'cache').mkdir(parents=True)
            (web / '.next' / 'BUILD_ID').write_text('id\n')
            for m in ('pg', 'better-sqlite3', 'next'):
                (web / 'node_modules' / m).mkdir(parents=True)
                (web / 'node_modules' / m / 'index.js').write_text('')
            (web / 'package-lock.json').write_text('{"lockfileVersion":3}\n')
            (web / '.build-commit').write_text(sha + '\n')
            if checker is not None:
                (web / 'scripts' / 'check-fixture-route-artifact.mjs').write_text(str(checker))
            real_node = subprocess.run(['bash', '-c', 'command -v node'], capture_output=True, text=True).stdout.strip()
            env = {**os.environ, 'PATH': f'{d}/bin:{os.environ["PATH"]}', 'REAL_NODE': real_node, 'GITHUB_EVENT_NAME': event, 'REQUESTED_SHA': requested, 'SHA': sha,
                   'WORKFLOW_SHA': self.TIP, 'FAKE_HEAD': head, 'FAKE_ANCESTOR': str(ancestor), 'GITHUB_SERVER_URL': 'https://example.invalid',
                   'GITHUB_REPOSITORY': 'o/r', 'GITHUB_RUN_ID': '1'}
            (d / 'prebuilt').mkdir()
            built = subprocess.run(['bash', '-euo', 'pipefail', '-c', self.packaging], cwd=web, env=env, capture_output=True, text=True)
            if built.returncode:
                return built, sorted(p.name for p in (d / 'prebuilt').iterdir())
            made = subprocess.run(['bash', '-euo', 'pipefail', '-c', self.manifest], cwd=d, env=env, capture_output=True, text=True)
            manifest = d / 'prebuilt' / f'staging-prebuilt-{sha}.json'
            result = None
            if made.returncode == 0:
                import json
                import tarfile
                import hashlib
                m = json.loads(manifest.read_text())
                for key in ('next', 'modules'):
                    blob = (d / 'prebuilt' / m[key]['file']).read_bytes()
                    self.assertEqual(m[key]['sha256'], hashlib.sha256(blob).hexdigest(), key)
                    self.assertEqual(m[key]['bytes'], len(blob), key)
                with tarfile.open(d / 'prebuilt' / m['next']['file']) as t:
                    stamped = t.extractfile('.build-commit').read().decode().strip()
                with tarfile.open(d / 'prebuilt' / m['modules']['file']) as t:
                    modules = t.getnames()
                result = (m, stamped, modules)
            return made, result

    def test_explicit_historical_rebuild_yields_a_complete_readable_manifest_set(self):
        made, result = self.build_and_manifest('workflow_dispatch', self.OLD, self.OLD, self.OLD, 0)
        self.assertEqual(made.returncode, 0, made.stderr)
        manifest, stamped, modules = result
        self.assertEqual(manifest['commit'], self.OLD)
        self.assertEqual(stamped, self.OLD)
        self.assertEqual(manifest['next']['file'], f'staging-next-{self.OLD}.tgz')
        self.assertEqual(manifest['modules']['file'], f'staging-modules-{self.OLD}.tgz')
        self.assertTrue(any(n.endswith('node_modules/pg/index.js') for n in modules))

    def test_a_refused_build_stops_at_the_gate_and_leaves_nothing_to_publish(self):
        for case, reason in ((('push', '', self.TIP, self.TIP, 0, None), 'checker missing'),
                             (('workflow_dispatch', self.OLD, self.OLD, self.OLD, 1, None), 'checker missing'),
                             (('workflow_dispatch', self.OLD, self.OLD, self.OLD, 0, 1), '')):
            built, left = self.build_and_manifest(*case)
            self.assertNotEqual(built.returncode, 0, case)
            self.assertIn(reason, built.stderr, case)
            self.assertEqual(left, [], f'{case}: no archive or manifest may exist after the gate refuses')



if __name__ == '__main__':
    unittest.main()
