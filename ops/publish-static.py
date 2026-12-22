#!/usr/bin/env python3
"""Copies the page files of the given releases into one folder that the web server serves ahead of the app.

Usage: publish-static.py [--no-prune] <dest> <web dir> [<web dir> ...]     (run as the app user; <dest> belongs to it)

A running Next server lists its page files once, at start, so only files outside the app processes can follow a switch in
either direction without a restart. This runs with the app's own privileges, so it can read and write nothing the app could not:
root never reads these trees. Before a switch it only adds (--no-prune), so an aborted deploy changes nothing the live release
needs; after the switch it also drops the files of releases that are no longer live. The marker file lets the deploy ask the
public site whether the web server really serves this folder.
"""
import hashlib, os, shutil, stat, sys, uuid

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

MARKER = 'dazl-static-probe'

def digest_of(fd):
    h = hashlib.sha256()
    with os.fdopen(os.dup(fd), 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
    return h.hexdigest()

def digest_path(path):
    try:
        with open(path, 'rb') as f: return hashlib.sha256(f.read()).hexdigest()
    except FileNotFoundError:
        return None

def main(dest, webs, prune):
    os.umask(0o022)  # the web server's identity must read what the app user writes, whatever the caller's umask
    out = os.path.join(dest, '_next', 'static')
    os.makedirs(out, mode=0o755, exist_ok=True)
    # Pass 1 judges everything and changes nothing: page file names carry their content hash, so a name that is already
    # served, or published by two releases, with other bytes is a refusal rather than a replacement of what tabs use.
    plan, seen = [], {}
    for web in webs:
        root = os.open(os.path.join(web, '.next', 'static'), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for rel in own_files(web):
                fd = open_under(root, rel)
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode): raise ValueError('%r is not a plain file' % rel)
                    d = digest_of(fd)
                finally:
                    os.close(fd)
                target = os.path.join(out, rel)
                if seen.setdefault(rel, d) != d or digest_path(target) not in (None, d):
                    raise ValueError('%r has different contents than the page file already published under that name; nothing published' % rel)
                plan.append((web, rel, d, target))
        finally:
            os.close(root)
    want = {os.path.join(out, MARKER)}
    for web, rel, d, target in plan:
        want.add(os.path.normpath(target))
        if os.path.exists(target): continue
        root = os.open(os.path.join(web, '.next', 'static'), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fd = open_under(root, rel)
            try:
                os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)
                tmp = target + '.part'
                with os.fdopen(fd, 'rb', closefd=False) as src, open(tmp, 'wb') as dst: shutil.copyfileobj(src, dst)
                if digest_path(tmp) != d: os.remove(tmp); raise ValueError('%r changed while it was being published' % rel)
                os.chmod(tmp, 0o644); os.replace(tmp, target)
            finally:
                os.close(fd)
        finally:
            os.close(root)
    # A fresh value each time, so the deploy can tell this publication's response from a stale or foreign one.
    tmp = os.path.join(out, MARKER + '.part')
    with open(tmp, 'w') as m: m.write('%s\n' % uuid.uuid4())
    os.chmod(tmp, 0o644); os.replace(tmp, os.path.join(out, MARKER))
    for d, dirs, files in os.walk(out, topdown=False) if prune else ():
        for n in files:
            if os.path.normpath(os.path.join(d, n)) not in want: os.remove(os.path.join(d, n))
        if d != out and not os.listdir(d): os.rmdir(d)
    print('publish-static: %d page files of %d releases' % (len(want), len(webs)))

if __name__ == '__main__':
    args = sys.argv[1:]; prune = '--no-prune' not in args; args = [a for a in args if a != '--no-prune']
    if len(args) < 2: sys.exit(__doc__)
    try: main(args[0], args[1:], prune)
    except (OSError, ValueError) as e: sys.exit('publish-static: ' + str(e))
