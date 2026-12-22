"""The #988 fixture package carries its own health judge. Intent (review): the package's preflight reads health with the packaged
judge, with no checkout beside it, and a failed transport is never a healthy answer."""
import json, os, re, subprocess, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PKG = HERE / 'fixture-988'
VECTORS = json.loads((HERE.parent / 'health-judge-vectors.json').read_text())['vectors']


class FixtureJudge(unittest.TestCase):
    def ready_fn(self):
        return re.search(r'^ready\(\) \{.*\}$', (PKG / 'fixture-988.sh').read_text(), re.M).group(0)

    def run_ready(self, curl_body):
        with tempfile.TemporaryDirectory() as t:
            t = Path(t); (t / 'curl').write_text(curl_body); (t / 'curl').chmod(0o755)
            r = subprocess.run(['bash', '-c', f'{self.ready_fn()}\nready 5 http://x/api/health'], capture_output=True, text=True,
                               env={'PATH': f'{t}:{os.environ["PATH"]}', 'HERE': str(PKG)})
            return r.stdout.strip()

    def test_the_packaged_judge_is_the_release_judge_and_is_listed(self):
        self.assertEqual((PKG / 'lib/health-smoke.mjs').read_bytes(), (HERE.parent / 'health-smoke.mjs').read_bytes())
        self.assertEqual(subprocess.run(['sha256sum', '--check', '--quiet', 'SHA256SUMS'], cwd=PKG).returncode, 0)
        self.assertIn('lib/health-smoke.mjs', (PKG / 'SHA256SUMS').read_text())

    def test_every_shared_vector_is_judged_through_the_packaged_read(self):
        for v in VECTORS:
            body = v['body'] if isinstance(v['body'], str) else json.dumps(v['body'])
            out = self.run_ready(f"#!/bin/sh\nprintf '%s\\n%s' '{body}' {v['status']}\n")
            self.assertEqual(out != '- -', v['ready'], f"{v['name']}: {out}")
            if v['ready']: self.assertEqual(out.split()[0], v['body']['commit'], 'the packaged read names the commit it judged')

    def test_a_failed_transport_is_not_a_healthy_answer(self):
        self.assertEqual(self.run_ready('#!/bin/sh\nexit 7\n'), '- -')
        good = '{"ok":true,"commit":"1f3a5c7e9b0d2f4a6c8e0b1d3f5a7c9e1b3d5f70"}'
        self.assertEqual(self.run_ready(f"#!/bin/sh\nprintf '%s\\n200' '{good}'\nexit 18\n"), '- -', 'a 200 body after a failed transfer')


if __name__ == '__main__':
    unittest.main()
