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


if __name__ == '__main__':
    unittest.main()
