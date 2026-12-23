"""Exercise the installed staging-first entry points against disposable prebuilt releases.

The fixture serves GitHub-shaped assets over loopback HTTPS and substitutes for systemd and the app.
Git, the puller, the staging driver, the extract step, SQLite recovery and the health verdict are real.
"""
import functools
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import pwd
import shutil
import sqlite3
import ssl
import subprocess
import tarfile
import tempfile
import threading
import unittest
import urllib.request

from test_installer import git

OPS = Path(__file__).resolve().parents[1]
INSTALLER = OPS / 'release/installer.sh'
CHECKS = 'ops/acceptance/batch.json'
APP_UNIT = 'dazl-staging.service'


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pack(path, files):
    with tarfile.open(path, 'w:gz') as archive:
        for name, body in files.items():
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(body), 0o644
            archive.addfile(info, io.BytesIO(body))
    return {'file': path.name, 'sha256': digest(path), 'bytes': path.stat().st_size}


class Loopback(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path != '/api/health':
            return super().do_GET()
        served = Path(self.directory) / 'served.json'
        body = served.read_bytes() if served.exists() else b'{"ok":false}'
        self.send_response(200 if json.loads(body)['ok'] else 503)
        self.end_headers()
        self.wfile.write(body)


class StagingPromotion(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.t = t = Path(tmp.name)
        t.chmod(0o755)
        for d in ('origin', 'stage', 'data', 'bin', 'assets', 'installed'):
            (t / d).mkdir(mode=0o755)
        self.user = pwd.getpwnam('nobody') if os.getuid() == 0 else pwd.getpwuid(os.getuid())
        self.repo = t / 'origin'
        git(self.repo, 'init', '-q', '-b', 'main')
        gitconfig = t / 'gitconfig'
        gitconfig.write_text(f'[safe]\n directory = {self.repo}\n directory = {self.repo / ".git"}\n')
        self.db = t / 'data/app.db'
        with sqlite3.connect(self.db) as db:
            db.execute('create table rehearsal (deploys int not null)')
            db.execute('insert into rehearsal values (0)')
        if os.getuid() == 0:
            for path in (t / 'stage', self.db.parent, self.db):
                os.chown(path, self.user.pw_uid, self.user.pw_gid)
        (t / 'stage.env').write_text(f'DAZL_ENV=staging\nPUBLIC_BASE_URL=https://staging.rehearsal.test\nDB_PATH={self.db}\n')
        for name in ('pull-prebuilt.sh', 'deploy.sh', 'contain.py', 'recovery_point.py'):
            target = t / 'installed' / name
            shutil.copyfile(OPS / 'staging' / name, target)
            target.chmod(0o644)
        shutil.copyfile(OPS / 'health-smoke.mjs', t / 'installed/health-smoke.mjs')
        shutil.copyfile(OPS / 'carry-static.sh', t / 'carry-static.sh')
        installed = t / 'installed/deploy.sh'
        installed.write_text(installed.read_text() + '\n# The installed driver predates the release bundle.\n')
        self.installer = t / 'installed/deploy-prod.sh'
        shutil.copyfile(INSTALLER, self.installer)
        # The unit runs the installed puller for either entry point; the app snapshots the slot and build on restart.
        self.command('systemctl', f'''#!/usr/bin/env bash
set -eu
case "$1:$*" in
  show:*) echo "STAGING_PREBUILT_STATE=$T/pstate";;
  start:*dazl-staging-prebuilt.service) exec bash "$T/installed/pull-prebuilt.sh";;
  stop:*{APP_UNIT}) rm -f "$T/assets/served.json";;
  restart:*{APP_UNIT})
    python3 - "$T" <<'PY'
import json, os, sys
from pathlib import Path
root = Path(sys.argv[1])
web = root / 'stage/current/web'
sha = (web / '.build-commit').read_text().strip()
if (root / 'state/release.env').read_text().strip() != 'DAZL_COMMIT_SHA=' + sha:
    sys.exit('release environment names a different commit than the running build')
record = dict(ok=not (web / '.next/unhealthy').exists(), commit=sha, instance=os.urandom(6).hex(),
              build=(web / '.next/BUILD_ID').read_text().strip())
(root / 'assets/served.json').write_text(json.dumps(record))
PY
    ;;
  *) exit 1;;
esac
''')
        self.command('date', '''#!/bin/sh
if [ "$*" = +%s ]; then cat "$T/clock"; else exec /bin/date "$@"; fi
''')
        self.clock(1800000000)
        cert, key = t / 'cert.pem', t / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
                        '-keyout', str(key), '-out', str(cert)], capture_output=True, check=True)
        forge = self.server()
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        forge.socket = ctx.wrap_socket(forge.socket, server_side=True)
        self.start(forge)
        app = self.server()
        self.start(app)
        self.health_url = f'http://127.0.0.1:{app.server_port}/api/health'
        base = f'https://localhost:{forge.server_port}'
        env = {'T': t, 'HOME': t, 'STAGING_USER': self.user.pw_name, 'STAGING_TRUSTED_UID': os.getuid(),
               'STAGING_ROOT': t / 'stage',
               'STAGING_STATE_ROOT': t / 'state', 'STAGING_RECOVERY_ROOT': t / 'recovery',
               'STAGING_BACKUP_DIR': t / 'backups', 'STAGING_PREBUILT_STATE': t / 'pstate',
               'STAGING_PREBUILT_DIR': t / 'downloads', 'STAGING_ENV_FILE': t / 'stage.env',
               'STAGING_DEPLOY_SH': installed, 'STAGING_REPO_URL': self.repo.as_uri(),
               'STAGING_PORT': app.server_port, 'STAGING_HEALTH_TRIES': 1, 'STAGING_MIGRATE': 'python3 migrate.py',
               'FIRST_RELEASE_BYTES': 1, 'DISK_RESERVE_BYTES': 0, 'MIN_FREE_BYTES': 1,
               'PROD_DB_PATH': t / 'prod/app.db', 'DAZL_RELEASE_STORE': t / 'store', 'DAZL_RELEASE_MIRROR': t / 'mirror.git',
               'DAZL_RELEASE_LOCK': t / 'installer.lock', 'DAZL_REPO_URL': self.repo, 'STAGING_PREBUILT_BASE_URL': base,
               'PROD_PREBUILT_BASE_URL': base, 'CURL_CA_BUNDLE': cert, 'DAZL_BOX_MARKERS': t / 'installed',
               'PATH': f"{t / 'bin'}:{os.environ['PATH']}", 'GIT_CONFIG_GLOBAL': gitconfig}
        self.env = {k: str(v) for k, v in env.items()}

    def command(self, name, body):
        path = self.t / 'bin' / name
        path.write_text(body)
        path.chmod(0o755)

    def server(self):
        return http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Loopback, directory=str(self.t / 'assets')))

    def start(self, server):
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def clock(self, value):
        (self.t / 'clock').write_text(f'{value}\n')

    def commit_release(self, name, historical=False):
        repo = self.repo
        stage = repo / 'ops/staging'
        stage.mkdir(parents=True, exist_ok=True)
        for file in ('deploy.sh', 'pull-prebuilt.sh', 'contain.py', 'recovery_point.py'):
            shutil.copyfile(OPS / 'staging' / file, stage / file)
        for file in ('carry-static.sh', 'health-smoke.mjs'):
            shutil.copyfile(OPS / file, repo / 'ops' / file)
        prod = repo / 'ops/prod/deploy-prod.sh'
        prod.parent.mkdir(exist_ok=True)
        prod.write_text(f'#!/bin/bash\nset -eu\nprintf "%s %s %s\\n" "{name}" "$1" "${{PROD_EXPECT_MANIFEST_SHA256:--}}" >> "$T/production"\n')
        (repo / 'ops/acceptance').mkdir(exist_ok=True)
        (repo / CHECKS).write_text('[{"check":"readiness.sh","issue":1}]\n')
        if not historical:
            (repo / 'ops/release').mkdir(exist_ok=True)
            shutil.copyfile(INSTALLER, repo / 'ops/release/installer.sh')
        web = repo / 'web'
        web.mkdir(exist_ok=True)
        (web / 'package-lock.json').write_text('{"name":"dazl-rehearsal","lockfileVersion":3}\n')
        (web / 'migrate.py').write_text('import os, sqlite3\nwith sqlite3.connect(os.environ["DB_PATH"]) as db:\n    db.execute("update rehearsal set deploys = deploys + 1")\n')
        git(repo, 'add', '-A')
        git(repo, 'commit', '-qm', name)
        sha = git(repo, 'rev-parse', 'HEAD')
        self.publish(sha, name)
        return sha

    def publish(self, sha, build, unhealthy=False):
        assets = self.t / 'assets'
        files = {'.build-commit': f'{sha}\n'.encode(), '.next/BUILD_ID': f'{build}\n'.encode()}
        if unhealthy:
            files['.next/unhealthy'] = b'503\n'
        manifest = {'commit': sha, 'arch': self.node('process.arch'), 'node_abi': self.node('process.versions.modules'),
                    'lock_sha256': digest(self.repo / 'web/package-lock.json'),
                    'next': pack(assets / f'staging-next-{sha}.tgz', files),
                    'modules': pack(assets / f'staging-modules-{sha}.tgz', {'node_modules/next/package.json': b'{"name":"next"}'})}
        (assets / f'staging-prebuilt-{sha}.json').write_text(json.dumps(manifest))
        prod = assets / f'prod-prebuilt-{sha}.json'
        prod.write_text(json.dumps(manifest))
        return prod

    def node(self, expression):
        return subprocess.check_output(['node', '-p', expression], text=True).strip()

    def operate(self, script, *args, want=0, env=None):
        r = subprocess.run(['bash', str(script), *args], env={**self.env, **(env or {})},
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=100, cwd=self.t)
        self.assertEqual(r.returncode, want, r.stdout)
        return r.stdout

    def timer(self):
        return self.operate(self.t / 'installed/pull-prebuilt.sh')

    def stage(self, sha, want=0):
        return self.operate(self.installer, '--staging', sha, f'--checks={CHECKS}', want=want)

    def release(self, sha, *args, want=0):
        return self.operate(self.installer, *args, sha, f'--checks={CHECKS}', f'--attempt={self.attempt()}', want=want)

    def attempt(self):
        return (self.t / 'pstate/live').read_text().split()[2]

    def health(self, sha, build):
        with urllib.request.urlopen(self.health_url, timeout=3) as response:
            body = json.load(response)
        self.assertEqual((body['ok'], body['commit'], body['build']), (True, sha, build))
        return body

    def deploys(self):
        with sqlite3.connect(self.db) as db:
            return db.execute('select deploys from rehearsal').fetchone()[0]

    def test_timer_first_mismatch_runs_verified_scripts_and_preserves_a_same_commit_rollback(self):
        sha = self.commit_release('app')
        self.timer()
        first = self.health(sha, 'app')
        self.assertEqual(self.deploys(), 1)
        slot = (self.t / 'stage/current').readlink()
        self.stage(sha)
        second = self.health(sha, 'app')
        self.assertNotEqual(second['instance'], first['instance'])
        self.assertEqual((self.t / 'stage/current').readlink(), Path(f'{slot}.redeploy'))
        self.assertTrue(slot.is_dir())
        self.assertEqual(self.deploys(), 2)
        bundle = self.t / 'store' / sha / 'ops/staging'
        scripts = hashlib.sha256((bundle / 'deploy.sh').read_bytes() + (bundle / 'pull-prebuilt.sh').read_bytes()).hexdigest()
        self.assertEqual((self.t / 'pstate/live').read_text().split()[-1], scripts)
        print(f'timer first: {sha} instance {first["instance"]} -> {second["instance"]}; verified scripts {scripts}')

        # The staging reset recipe says deleting current-sha does not redeploy the live commit.
        current_sha = self.t / 'state/current-sha'
        current_sha.unlink()
        self.operate(bundle / 'deploy.sh', env={'STAGING_SHA': sha,
                     'STAGING_BUILD': f"bash '{bundle / 'pull-prebuilt.sh'}' --extract '{self.t / 'downloads'}'"})
        self.assertEqual(self.health(sha, 'app')['instance'], second['instance'])
        self.assertEqual(self.deploys(), 2)
        self.assertFalse(current_sha.exists())
        print('staging reset: removing current-sha did not restart or migrate the serving release')
        current_sha.write_text(f'{sha}\n')

        # A later bundle mismatch must use the other slot and roll back if the new build starts but is unhealthy.
        self.publish(sha, 'refused', unhealthy=True)
        receipt = self.t / 'pstate/live'
        app, manifest, attempt, _ = receipt.read_text().split()
        installed_scripts = hashlib.sha256((self.t / 'installed/deploy.sh').read_bytes() + (self.t / 'installed/pull-prebuilt.sh').read_bytes()).hexdigest()
        receipt.write_text(f'{app} {manifest} {attempt} {installed_scripts}\n')
        out = self.stage(sha, want=1)
        self.assertIn(f'rolled back: {sha} is live again', out)
        self.assertEqual((self.t / 'stage/current').readlink(), Path(f'{slot}.redeploy'))
        self.health(sha, 'app')
        self.assertEqual(self.deploys(), 2)
        self.assertFalse(receipt.exists(), 'a failed cutover cannot certify a receipt')
        out = self.stage(sha, want=1)
        self.assertIn('which build it is was never recorded', out)
        self.assertEqual(self.deploys(), 2)
        print('timer first: same-commit unhealthy cutover restored the prior build and database; unclear provenance refused')

    def test_historical_app_and_script_bundle_are_checked_separately_and_timer_waits_through_cleanup(self):
        old = self.commit_release('historical', historical=True)
        new = self.commit_release('approved-scripts')
        self.operate(self.installer, '--prepare', new)
        prod_manifest = self.t / 'assets' / f'prod-prebuilt-{old}.json'
        expected = prod_manifest.read_bytes()
        prod_manifest.write_bytes(expected.replace(old.encode(), new.encode()))
        self.assertIn(f'production build manifest does not name {old}', self.stage(old, want=1))
        self.assertFalse((self.t / 'stage/current').exists())
        prod_manifest.write_bytes(expected)
        self.stage(old)
        self.health(old, 'historical')
        self.assertIn('no current pass on staging', self.release(old, want=1))
        self.assertFalse((self.t / 'production').exists())
        self.release(old, '--staged')
        self.release(old)
        self.assertEqual((self.t / 'production').read_text().strip(), f'approved-scripts {old} {digest(prod_manifest)}')
        self.assertEqual((self.t / 'store/current').readlink().name, new)
        self.assertFalse((self.t / 'store/.passed' / old).exists())
        print(f'historical: app {old}, scripts {new}; production manifest={digest(prod_manifest)}; promotion without staging certification and the wrong manifest were refused')

        start = int((self.t / 'clock').read_text())
        until, app, attempt = (self.t / 'pstate/hold').read_text().split()
        self.assertEqual((app, attempt), (old, self.attempt()))
        # The previous 30-minute expiry ended during the bounded post-switch phase.
        self.clock(start + 33 * 60)
        self.assertIn('held for a release check', self.timer())
        self.health(old, 'historical')
        self.clock(int(until))
        self.timer()
        self.health(new, 'approved-scripts')
        print(f'hold: historical release still served after 33 minutes, timer moved at {int(until) - start} seconds')
