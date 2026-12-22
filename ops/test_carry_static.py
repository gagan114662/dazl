"""ops/carry-static.sh keeps the previous release's page files served after a switch.

Intent (the task's goal): "the previous release's page files still served after a switch". A browser tab opened on the old release
asks for its hashed chunks by name; the new release must still have them, but files must not pile up generation after generation.
"""
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / 'carry-static.sh'


def release(root, name, files):
    web = root / name / 'web'
    for f in files:
        p = web / '.next' / 'static' / f; p.parent.mkdir(parents=True, exist_ok=True); p.write_text(f'{name}:{f}')
    return web


def carry(old, new):
    return subprocess.run(['bash', str(SCRIPT), str(old), str(new)], capture_output=True, text=True)


class CarryStatic(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def has(self, web, f):
        return (web / '.next' / 'static' / f).exists()

    def test_the_previous_releases_chunks_are_still_there_after_the_switch(self):
        old = release(self.root, 'one', ['chunks/app-aaa.js', 'css/site-111.css'])
        new = release(self.root, 'two', ['chunks/app-bbb.js'])
        r = carry(old, new)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((new / '.next/static/chunks/app-aaa.js').read_text(), 'one:chunks/app-aaa.js')
        self.assertTrue(self.has(new, 'css/site-111.css'))
        self.assertEqual((new / '.next/static/chunks/app-bbb.js').read_text(), 'two:chunks/app-bbb.js', 'a file the new release has is its own')

    def test_files_do_not_pile_up_across_generations(self):
        one = release(self.root, 'one', ['chunks/one.js'])
        two = release(self.root, 'two', ['chunks/two.js']); carry(one, two)
        three = release(self.root, 'three', ['chunks/three.js']); carry(two, three)
        self.assertTrue(self.has(three, 'chunks/two.js'))
        self.assertFalse(self.has(three, 'chunks/one.js'), 'only the previous release is kept, not every release before it')

    def test_the_carried_file_is_not_a_second_copy_on_disk(self):
        old = release(self.root, 'one', ['chunks/a.js']); new = release(self.root, 'two', ['chunks/b.js'])
        carry(old, new)
        self.assertEqual((old / '.next/static/chunks/a.js').stat().st_ino, (new / '.next/static/chunks/a.js').stat().st_ino)

    def test_a_name_in_the_list_cannot_reach_outside_the_static_folder(self):
        old = release(self.root, 'one', ['chunks/a.js']); new = release(self.root, 'two', ['chunks/b.js'])
        # Climbing out of static/ lands in a different folder for each release, so a missing guard would write into the new release's.
        (self.root / 'one' / 'x').mkdir(); (self.root / 'one' / 'x' / 'secret').write_text('x')
        (old / '.next' / 'dazl-own-static').write_text('./../../../x/secret\n./chunks/a.js\n')
        carry(old, new)
        self.assertFalse((self.root / 'two' / 'x' / 'secret').exists(), 'a name that climbs out of static/ is ignored')
        self.assertTrue(self.has(new, 'chunks/a.js'))

    def test_a_release_without_static_files_is_refused(self):
        old = release(self.root, 'one', ['a.js']); new = self.root / 'two' / 'web'; (new / '.next').mkdir(parents=True)
        self.assertEqual(carry(old, new).returncode, 1)

    def test_the_first_release_has_nothing_to_carry(self):
        new = release(self.root, 'one', ['chunks/a.js'])
        r = carry(self.root / 'none' / 'web', new)
        self.assertEqual(r.returncode, 0, r.stderr); self.assertTrue(self.has(new, 'chunks/a.js'))


if __name__ == '__main__':
    unittest.main()
