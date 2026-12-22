"""The isolated staging request pins the deployed source and keeps it off deployed hosts."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

STAGING = Path(__file__).resolve().parent
ENTRY = 'test/helpers/scan-worker-child.mts'


class CandidateSourceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tools = Path(tmp.name)
        self.docker = self.tools / 'docker'
        self.trace = self.tools / 'docker-contacted'
        self.env = dict(os.environ, PATH=f'{self.tools}:{os.environ["PATH"]}')
        self.env.pop('DAZL_CANDIDATE_EXTRA_BOX_MARKER', None)
        self.sha = self.git('rev-parse', 'HEAD')

    def git(self, *args):
        return subprocess.check_output(['git', '-C', STAGING, *args], text=True).strip()

    def stand_in_docker(self, code):
        self.docker.write_text('#!/bin/sh\n' + code)
        self.docker.chmod(0o755)

    def up(self, *args):
        return subprocess.run(
            ['bash', STAGING / 'candidate.sh', 'up', '0123456789abcdef', *args],
            env=self.env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15,
        )

    def test_up_rejects_unpinned_sources_and_invalid_worker_entries_before_docker(self):
        self.stand_in_docker(f'touch "{self.trace}"\nexit 42\n')
        blob = self.git('rev-parse', 'HEAD:AGENTS.md')
        for args, error in [(['HEAD'], 'use a full lowercase commit SHA'),
                            ([blob], 'candidate commit is not in this checkout'),
                            ([self.sha, '120001'], 'hold must be 0 to 120000 milliseconds'),
                            ([self.sha, '0', 'test/../scripts/scan-worker.mts'], 'under web/test/'),
                            ([self.sha, '0', 'test/missing.mts'], 'worker test entry is not in the candidate commit')]:
            with self.subTest(args=args):
                self.trace.unlink(missing_ok=True)
                result = self.up(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
                self.assertFalse(self.trace.exists())

    def test_up_refuses_a_deployed_host_before_docker(self):
        self.stand_in_docker(f'touch "{self.trace}"\nexit 42\n')
        marker = self.tools / 'deployed-host-marker'
        marker.mkdir()
        self.env['DAZL_CANDIDATE_EXTRA_BOX_MARKER'] = str(marker)
        result = self.up(self.sha)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('refusing to run on a deployed host', result.stderr)
        self.assertFalse(self.trace.exists())

    def test_up_streams_the_pinned_web_checkout_without_resolving_head(self):
        git_dir = self.tools / 'unborn.git'
        objects = self.git('rev-parse', '--path-format=absolute', '--git-path', 'objects')
        root = self.git('rev-parse', '--show-toplevel')
        subprocess.run(['git', 'init', '--bare', '--quiet', git_dir], check=True)
        self.env.update(GIT_DIR=str(git_dir), GIT_WORK_TREE=root, GIT_ALTERNATE_OBJECT_DIRECTORIES=objects)
        self.stand_in_docker(f'''case " $* " in *" volume ls "*) exit 0;; esac
cat > "{self.trace}"
exit 42
''')
        result = self.up(self.sha)
        self.assertEqual(result.returncode, 42, result.stderr)
        with self.trace.open('rb') as archive:
            actual = subprocess.check_output(['git', 'get-tar-commit-id'], stdin=archive, text=True).strip()
        self.assertEqual(actual, self.sha)
        subprocess.run(['tar', '-tf', self.trace, 'web/package-lock.json'], check=True, capture_output=True)

    def test_up_passes_the_committed_worker_test_entry_to_compose(self):
        self.stand_in_docker(f'''case " $* " in *" volume ls "*) exit 0;; esac
cat >/dev/null
case " $* " in
  *" up -d --wait --wait-timeout 10 worker "*) printf '%s\\n' "$CANDIDATE_WORKER" > "{self.trace}";;
esac
''')
        result = self.up(self.sha, '0', ENTRY)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.trace.read_text().strip(), ENTRY)
