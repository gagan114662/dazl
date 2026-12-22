"""The rehearsal scripts' own judgments, run on their real functions (cut out of the scripts) with a stand-in curl.

Intent: review findings on the rehearsals: an asset response is accepted only when the transfer completed, and a packaged
fixture refusal counts only with its exit status 3 and its reason."""
import os, re, subprocess, tempfile, unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def function(path, name):
    text = open(os.path.join(REPO, path)).read()
    m = re.search(r'^%s\(\) \{.*?^\}' % re.escape(name), text, re.S | re.M)
    assert m, name
    return m.group(0)


def run(script, curl_body=''):
    with tempfile.TemporaryDirectory() as d:
        curl = os.path.join(d, 'curl')
        open(curl, 'w').write('#!/bin/sh\n' + curl_body)
        os.chmod(curl, 0o755)
        return subprocess.run(['bash', '-c', script], capture_output=True, text=True,
                              env={'PATH': d + ':/usr/bin:/bin'}).stdout.strip()


SERVED = function('ops/prod-rehearsal/rehearse.sh', 'served')
REFUSED = function('ops/release/rehearse-pages.sh', 'refused_with')


class Oracles(unittest.TestCase):
    def test_a_complete_transfer_reports_its_status(self):
        self.assertEqual(run(SERVED + '\nserved http://x /dev/null', 'printf 200\n'), '200')

    def test_http_200_after_an_incomplete_transfer_is_not_a_response(self):
        # curl exit 18: the whole payload arrived with a 200 and the transfer still failed
        self.assertEqual(run(SERVED + '\nserved http://x /dev/null', 'printf 200\nexit 18\n'), '000')

    def test_a_refusal_needs_exit_3_and_its_reason(self):
        ok = 'fixture-988: REFUSED: health is not ready on d (it says: c)\nexit=3'
        cmd = lambda out: REFUSED + '\nrefused_with "$1" "health is not ready on d" && echo yes || echo no'
        for out, want in ((ok, 'yes'),
                          (ok.replace('exit=3', 'exit=0'), 'no'),
                          (ok.replace('health is not ready on d', 'something else'), 'no')):
            r = subprocess.run(['bash', '-c', cmd(out), '_', out], capture_output=True, text=True).stdout.strip()
            self.assertEqual(r, want, out)


if __name__ == '__main__':
    unittest.main()
