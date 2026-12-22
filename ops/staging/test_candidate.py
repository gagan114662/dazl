"""The isolated staging request pins the deployed source before contacting Docker."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

STAGING = Path(__file__).resolve().parent


class CandidateSourceTest(unittest.TestCase):
    def test_up_rejects_unpinned_sources_and_non_test_worker_entries_before_docker(self):
        sha, blob = subprocess.check_output(
            ['git', '-C', STAGING, 'rev-parse', 'HEAD', 'HEAD:AGENTS.md'], text=True
        ).splitlines()
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp)
            trace = tools / 'docker-contacted'
            docker = tools / 'docker'
            docker.write_text(f'#!/bin/sh\ntouch "{trace}"\nexit 42\n')
            docker.chmod(0o755)
            env = dict(os.environ, PATH=f'{tools}:{os.environ["PATH"]}')
            for args, error in [(['HEAD'], 'use a full lowercase commit SHA'),
                                ([blob], 'candidate commit is not in this checkout'),
                                ([sha, '0', 'scripts/scan-worker.mts'], 'under web/test/')]:
                with self.subTest(args=args):
                    trace.unlink(missing_ok=True)
                    result = subprocess.run(
                        ['bash', STAGING / 'candidate.sh', 'up', '0123456789abcdef', *args],
                        env=env, capture_output=True, text=True, timeout=5,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(error, result.stderr)
                    self.assertFalse(trace.exists())

    def test_up_streams_the_pinned_web_checkout_from_the_repository_root(self):
        sha = subprocess.check_output(['git', '-C', STAGING, 'rev-parse', 'HEAD'], text=True).strip()
        lock = subprocess.check_output(['git', '-C', STAGING, 'show', f'{sha}:web/package-lock.json'])
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp)
            received = tools / 'received-lock'
            docker = tools / 'docker'
            docker.write_text(f'''#!/bin/sh
case " $* " in *" volume ls "*) exit 0;; esac
tar -xOf - web/package-lock.json > "{received}" || exit 43
exit 42
''')
            docker.chmod(0o755)
            env = dict(os.environ, PATH=f'{tools}:{os.environ["PATH"]}')
            result = subprocess.run(
                ['bash', STAGING / 'candidate.sh', 'up', '0123456789abcdef', sha],
                env=env, capture_output=True, text=True, timeout=15,
            )
            self.assertEqual(received.read_bytes(), lock, result.stderr)
