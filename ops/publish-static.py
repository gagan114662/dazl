#!/usr/bin/env python3
"""Copies the page files of the given releases into one root-owned folder that the web server serves ahead of the app.

Usage: publish-static.py <dest> <web dir> [<web dir> ...]     (root; <dest>/_next/static/ holds exactly those releases' files)

A running Next server lists its page files once, at start, so only files outside the app processes can follow a switch in
either direction without a restart. The release folders belong to the app user, so every read here is by file descriptor
without following links: a link or a name leading out of the folder is refused, never followed as root.
"""
import os, shutil, stat, sys

def open_under(root_fd, rel):
    parts = rel.split('/')
    if rel.startswith('/') or any(p in ('', '.', '..') for p in parts):
        raise ValueError('bad page file name %r' % rel)
    fd, opened = root_fd, []
    try:
        for p in parts[:-1]:
            fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd); opened.append(fd)
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
    finally:
        for o in opened: os.close(o)

def own_files(web):
    """The files this release built: its own list, else everything it holds."""
    base = os.path.join(web, '.next')
    try:
        with open(os.path.join(base, 'dazl-own-static')) as f:
            return [l.strip()[2:] for l in f if l.startswith('./') and l.strip()[2:]]
    except FileNotFoundError:
        return [os.path.relpath(os.path.join(d, n), os.path.join(base, 'static'))
                for d, _, ns in os.walk(os.path.join(base, 'static')) for n in ns]

def main(dest, webs):
    out = os.path.join(dest, '_next', 'static')
    os.makedirs(out, mode=0o755, exist_ok=True)
    want = set()
    for web in webs:
        root = os.open(os.path.join(web, '.next', 'static'), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for rel in own_files(web):
                fd = open_under(root, rel)
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('%r is not a plain file' % rel)
                    target = os.path.join(out, rel); want.add(os.path.normpath(target))
                    os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)
                    tmp = target + '.part'
                    with os.fdopen(fd, 'rb', closefd=False) as src, open(tmp, 'wb') as dst: shutil.copyfileobj(src, dst)
                    os.chmod(tmp, 0o644); os.replace(tmp, target)
                finally:
                    os.close(fd)
        finally:
            os.close(root)
    for d, dirs, files in os.walk(out, topdown=False):
        for n in files:
            if os.path.normpath(os.path.join(d, n)) not in want: os.remove(os.path.join(d, n))
        if d != out and not os.listdir(d): os.rmdir(d)
    print('publish-static: %d page files of %d releases' % (len(want), len(webs)))

if __name__ == '__main__':
    if len(sys.argv) < 3: sys.exit(__doc__)
    try: main(sys.argv[1], sys.argv[2:])
    except (OSError, ValueError) as e: sys.exit('publish-static: ' + str(e))
