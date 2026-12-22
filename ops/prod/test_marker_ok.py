"""The deploy's page-file check before the switch (marker_ok in deploy-prod.sh).
Intent (review, publish page files without changing an aborted release): only a completed HTTP 200 carrying exactly the value this publication wrote lets the switch go on."""
import os, re, subprocess, tempfile, unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parent / 'deploy-prod.sh'
FN = re.search(r'^marker_ok\(\) \{.*?^\}$', DEPLOY.read_text(), re.M | re.S).group(0)


class MarkerOk(unittest.TestCase):
    def run_check(self, curl_script, written='fresh-value\n'):
        with tempfile.TemporaryDirectory() as t:
            t = Path(t); (t / 'static/_next/static').mkdir(parents=True)
            (t / 'static/_next/static/dazl-static-probe').write_text(written)
            (t / 'curl').write_text(curl_script); (t / 'curl').chmod(0o755)
            r = subprocess.run(['bash', '-c', f'{FN}\nmarker_ok'], capture_output=True, text=True,
                               env={'PATH': f'{t}:{os.environ["PATH"]}', 'PUBLIC_URL': 'https://x', 'STATIC_DIR': str(t / 'static')})
            return r.returncode

    @staticmethod
    def curl(body, code='200', exit_=0):
        return f'#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\nprintf %b "{body}" > "$out"\nprintf {code}\nexit {exit_}\n'

    def test_the_fresh_value_over_a_completed_200_passes(self):
        self.assertEqual(self.run_check(self.curl('fresh-value\\n')), 0)

    def test_anything_else_refuses_the_switch(self):
        for name, script, written in [('a redirect with the right body', self.curl('fresh-value\\n', '301'), 'fresh-value\n'),
                                      ('another value', self.curl('old-value\\n'), 'fresh-value\n'),
                                      ('an incomplete transfer', self.curl('fresh-value\\n', '200', 18), 'fresh-value\n'),
                                      ('an empty body for an empty marker', self.curl(''), '')]:
            self.assertNotEqual(self.run_check(script, written), 0, name)


if __name__ == '__main__':
    unittest.main()
