"""ops/publish-static.py: both live releases' page files in a root-owned folder served ahead of the app.
Intent (review, keep assets through each switch): a switch or an emergency rollback needs no restart for a tab of either version
to get its page files, and nothing the app user can link to is read as root."""
import os, subprocess, sys, tempfile, unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / 'publish-static.py'


def release(root, name, files, own=None):
    static = root / name / 'web' / '.next' / 'static'
    for rel, body in files.items():
        p = static / rel; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(body)
    if own is not None:
        (root / name / 'web' / '.next' / 'dazl-own-static').write_text(''.join(f'./{r}\n' for r in own))
    return root / name / 'web'


class PublishStatic(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.t = Path(self.tmp.name)
        self.dest = self.t / 'served'; self.dest.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def run_script(self, *webs):
        return subprocess.run([sys.executable, '-I', str(SCRIPT), str(self.dest), *map(str, webs)], capture_output=True, text=True)

    def served(self):
        base = self.dest / '_next' / 'static'
        return sorted(str(p.relative_to(base)) for p in base.rglob('*') if p.is_file()) if base.exists() else []

    def test_both_releases_files_are_served_and_a_third_ones_are_dropped(self):
        old = release(self.t, 'old', {'chunks/a-111.js': 'a', 'css/x-1.css': 'x'}, own=['chunks/a-111.js', 'css/x-1.css'])
        new = release(self.t, 'new', {'chunks/b-222.js': 'b', 'chunks/a-111.js': 'a'}, own=['chunks/b-222.js'])
        older = release(self.t, 'older', {'chunks/z-000.js': 'z'}, own=['chunks/z-000.js'])
        self.assertEqual(self.run_script(older).returncode, 0)
        r = self.run_script(old, new)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.served(), ['chunks/a-111.js', 'chunks/b-222.js', 'css/x-1.css'])
        self.assertEqual((self.dest / '_next/static/chunks/b-222.js').read_text(), 'b')
        self.assertEqual(oct((self.dest / '_next/static/chunks/b-222.js').stat().st_mode & 0o777), '0o644')

    def test_a_release_without_its_own_list_publishes_everything_it_holds(self):
        old = release(self.t, 'old', {'chunks/a.js': 'a'})
        self.assertEqual(self.run_script(old).returncode, 0)
        self.assertEqual(self.served(), ['chunks/a.js'])

    def test_a_link_in_the_release_is_refused_and_nothing_outside_is_read(self):
        secret = self.t / 'secret'; secret.write_text('private')
        web = release(self.t, 'new', {'chunks/ok.js': 'ok'}, own=['chunks/ok.js', 'chunks/link.js'])
        os.symlink(secret, web / '.next/static/chunks/link.js')
        r = self.run_script(web)
        self.assertEqual(r.returncode, 1); self.assertIn('publish-static', r.stderr)
        self.assertNotIn('private', ''.join(p.read_text() for p in self.dest.rglob('*') if p.is_file()))

    def test_a_folder_link_and_a_climbing_name_are_refused(self):
        outside = self.t / 'outside'; outside.mkdir(); (outside / 'f.js').write_text('private')
        web = release(self.t, 'new', {'chunks/ok.js': 'ok'}, own=['dir/f.js'])
        os.symlink(outside, web / '.next/static/dir')
        self.assertEqual(self.run_script(web).returncode, 1)
        (web / '.next/dazl-own-static').write_text('./../../../secret\n')
        self.assertEqual(self.run_script(web).returncode, 1)


if __name__ == '__main__':
    unittest.main()
