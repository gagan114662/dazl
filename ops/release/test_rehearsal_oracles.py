"""The rehearsal scripts' own judgments, run on their real functions (cut out of the scripts) with a stand-in curl.

Intent: review findings on the rehearsals: an asset response is accepted only when the transfer completed, and a packaged
fixture refusal counts only with its exit status 3 and its reason."""
import os, re, subprocess, tempfile, unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def function(path, name):
    text = open(os.path.join(REPO, path)).read()
    m = re.search(r'^%s\(\) \{[^\n]*\}(?=[ \t]*(#.*)?$)' % re.escape(name), text, re.M) or \
        re.search(r'^%s\(\) \{.*?^\}' % re.escape(name), text, re.S | re.M)
    assert m, name
    return m.group(0)


def run(script, curl_body='', **stubs):
    with tempfile.TemporaryDirectory() as d:
        for name, body in dict(stubs, curl=curl_body).items():
            open(os.path.join(d, name), 'w').write('#!/bin/sh\n' + body)
            os.chmod(os.path.join(d, name), 0o755)
        return subprocess.run(['bash', '-c', script], capture_output=True, text=True,
                              env={'PATH': d + ':/usr/bin:/bin'}).stdout.strip()


SERVED = function('ops/prod-rehearsal/rehearse.sh', 'served')
REFUSED_CONNECTION = function('ops/prod-rehearsal/rehearse.sh', 'refused_connection')
CHUNK_OK = function('ops/release/rehearse-staging-path.sh', 'chunk_ok')
NOTE_IS = function('ops/release/rehearse-staging-path.sh', 'note_is')
DB_NOTE = function('ops/release/rehearse-staging-path.sh', 'db_note')
PREFLIGHT = function('ops/release/rehearse-pages.sh', 'preflight')
REFUSED = function('ops/release/rehearse-pages.sh', 'refused')


class Oracles(unittest.TestCase):
    def test_a_complete_transfer_reports_its_status(self):
        self.assertEqual(run(SERVED + '\nserved http://x /dev/null', 'printf 200\n'), '200')

    def test_http_200_after_an_incomplete_transfer_is_not_a_response(self):
        # curl exit 18: the whole payload arrived with a 200 and the transfer still failed
        self.assertEqual(run(SERVED + '\nserved http://x /dev/null', 'printf 200\nexit 18\n'), '000')

    def test_a_fixture_refusal_counts_only_with_exit_3_and_its_reason(self):
        # the real preflight wrapper and refused() run against a stand-in fixture package
        reason = 'fixture-988: REFUSED: health is not ready on d (it says: c)'
        def ask(body, words):
            with tempfile.TemporaryDirectory() as pkg:
                open(os.path.join(pkg, 'fixture-988.sh'), 'w').write(body)
                script = 'PKG=%s\n%s\n%s\npreflight x y\nrefused "$1" && echo yes || echo no' % (pkg, PREFLIGHT, REFUSED)
                return subprocess.run(['bash', '-c', script, '_', words], capture_output=True, text=True).stdout.strip()
        words = 'health is not ready on d'
        self.assertEqual(ask('echo "%s"; exit 3\n' % reason, words), 'yes')
        self.assertEqual(ask('echo "%s"; exit 0\n' % reason, words), 'no')            # logged the refusal, then succeeded
        self.assertEqual(ask('echo "%s"; echo exit=3; exit 0\n' % reason, words), 'no')  # printing a status is not having one
        self.assertEqual(ask('echo "%s"; exit 1\n' % reason, words), 'no')
        self.assertEqual(ask('echo something else; exit 3\n', words), 'no')            # the right status for another reason

    def test_a_stopped_candidate_is_a_refused_connection_and_an_inactive_unit(self):
        def stopped(curl_exit, unit):
            return run(REFUSED_CONNECTION + '\nrefused_connection 3105 && echo yes || echo no', 'exit %d\n' % curl_exit,
                       systemctl='echo %s\n' % unit)
        self.assertEqual(stopped(7, 'inactive'), 'yes')
        self.assertEqual(stopped(28, 'inactive'), 'no')   # a timeout is not a refused connection
        self.assertEqual(stopped(0, 'inactive'), 'no')    # something answered
        self.assertEqual(stopped(7, 'active'), 'no')      # the unit is still up

    def test_staging_old_page_file_needs_a_completed_200_with_the_builds_bytes(self):
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, 'staging-build/A/web/.next/static/chunks'))
            open(os.path.join(root, 'staging-build/A/web/.next/static/chunks/a.js'), 'w').write('old bytes\n')
            def ask(curl_body):
                script = ('fail() { echo FAILED; exit 1; }\nROOT=%s SLOCAL=http://x\ndeclare -A SCHUNK=([A]=a.js)\n%s\nchunk_ok A 200 && echo ok'
                          % (root, CHUNK_OK))
                return run(script, 'while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\n' + curl_body)
            self.assertEqual(ask('printf "old bytes\\n" > "$out"; printf 200\n'), 'ok')
            self.assertEqual(ask('printf "other\\n" > "$out"; printf 200\n'), 'FAILED')                   # served other bytes
            self.assertEqual(ask('printf "old bytes\\n" > "$out"; printf 200\nexit 18\n'), 'FAILED')     # incomplete transfer
            self.assertEqual(ask('printf "old bytes\\n" > "$out"; printf 404\n'), 'FAILED')               # not served

    def test_the_rollback_row_oracle_reads_the_row_it_is_given(self):
        import sqlite3
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, 'app.db')
            c = sqlite3.connect(db); c.execute('create table rehearsal (note text)'); c.execute("insert into rehearsal values ('migrated-C')"); c.commit(); c.close()
            def ask(want):
                script = 'SVC_USER=x SDB=%s\n%s\n%s\nnote_is %s && echo yes || echo no' % (db, DB_NOTE, NOTE_IS, want)
                return run(script, sudo='shift 2; exec "$@"\n')
            self.assertEqual(ask('migrated-C'), 'yes')
            self.assertEqual(ask('migrated-B'), 'no')   # the row C wrote was not restored to B's value

    def test_the_staging_script_marker_is_written_only_by_a_deploy_that_went_live(self):
        text = open(os.path.join(REPO, 'ops/prod-rehearsal/rehearse.sh')).read()
        line = re.search(r'^  (sed -i "s#\^log \\"live:.*)$', text, re.M).group(1)
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, 'ops/staging')); os.makedirs(os.path.join(d, 'state'))
            marked = os.path.join(d, 'ops/staging/deploy.sh')
            open(marked, 'w').write(open(os.path.join(REPO, 'ops/staging/deploy.sh')).read())
            subprocess.run(['bash', '-c', 'SRC=%s g=B\n%s' % (d, line)], check=True)
            lines = open(marked).read().split('\n')
            live = next(i for i, l in enumerate(lines) if l == 'log "live: $new"')
            self.assertEqual(lines[live + 1], 'echo "B $new" > "$STATE/rehearsal-script"')
            env = os.path.join(d, 'env'); open(env, 'w').write('DAZL_ENV=staging\nPUBLIC_BASE_URL=https://staging.example.test\nDB_PATH=/x/app.db\n'); os.chmod(env, 0o600)
            r = subprocess.run(['bash', marked, '--check-env', env], capture_output=True, text=True,
                               env={'PATH': '/usr/bin:/bin', 'PROD_DB_PATH': '/y/app.db', 'STAGING_STATE_ROOT': os.path.join(d, 'state')})
            self.assertEqual((r.returncode, r.stdout.strip()), (0, 'env ok'))
            self.assertEqual(os.listdir(os.path.join(d, 'state')), [])   # a preflight leaves no marker


if __name__ == '__main__':
    unittest.main()
