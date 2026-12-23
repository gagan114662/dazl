"""ops/install-buyer-gateway.sh writes the units a gateway restart needs to let running calls finish (#2124; on 2026-12-20 a stop
on the gateway host cut a paying user's search).

The installer runs here against a temporary home. curl is replaced by a stub that answers the commit lookup and serves this
working copy's files (any other address goes to the real curl), and systemctl by a stub that starts the service the way systemd
would: it opens the port the socket unit names, passes it as fd 3 with LISTEN_FDS and LISTEN_PID, and runs ExecStart with the
unit's environment. So the installer's own health check answers only if the units and the gateway code agree on the port and
the socket handoff. No network beyond 127.0.0.1.
"""
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
INSTALL = HERE / 'install-buyer-gateway.sh'
SHA = '6f3c1d0b9e8a7f6e5d4c3b2a1908f7e6d5c4b3a2'

CURL = r'''#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    https://api.github.com/repos/*) printf '%s' "$GW_SHA"; exit 0 ;;
    https://raw.githubusercontent.com/*)
      out=""; prev=""
      for b in "$@"; do [ "$prev" = "-o" ] && out="$b"; prev="$b"; done
      cp "$GW_OPS/${a##*/}" "$out"; exit 0 ;;
  esac
done
exec "$GW_REAL_CURL" "$@"
'''

SYSTEMCTL = r'''
import os, re, shlex, socket, subprocess, sys
args = [a for a in sys.argv[1:] if a not in ('--user', '--quiet')]
with open(os.environ['GW_LOG'], 'a') as log:
    log.write(' '.join(args) + '\n')
units, state = os.environ['GW_UNITS'], os.environ['GW_STATE']
pid_file, socket_on = os.path.join(state, 'service.pid'), os.path.join(state, 'socket.active')

def read(name):
    with open(os.path.join(units, name)) as f:
        return f.read()

def stop_service():
    if os.path.exists(pid_file):
        with open(pid_file) as f:
            pid = int(f.read())
        os.remove(pid_file)
        try:
            os.kill(pid, 15)
        except ProcessLookupError:
            pass

verb, names = args[0], args[1:]
if verb == 'is-active':
    sys.exit(0 if os.path.exists(socket_on) else 3)
if verb == 'start' and names == ['dazl-buyer-gateway.socket']:
    open(socket_on, 'w').close()
if verb == 'stop' and names == ['dazl-buyer-gateway.service']:
    stop_service()
if verb == 'restart' and names == ['dazl-buyer-gateway.service']:
    if not os.path.exists(socket_on):
        sys.exit('the service requires dazl-buyer-gateway.socket, which is not started')
    stop_service()
    host, port = re.search(r'(?m)^ListenStream=(.+):(\d+)$', read('dazl-buyer-gateway.socket')).groups()
    held = socket.create_server((host, int(port)))
    service = read('dazl-buyer-gateway.service')
    env = {'PATH': os.environ['PATH']}
    with open(re.search(r'(?m)^EnvironmentFile=(.+)$', service).group(1)) as f:
        env.update(line.strip().split('=', 1) for line in f if '=' in line)
    for line in re.findall(r'(?m)^Environment=(.+)$', service):
        env.update(item.split('=', 1) for item in shlex.split(line))
    command = shlex.split(re.search(r'(?m)^ExecStart=(.+)$', service).group(1))
    # systemd hands the port over as fd 3 and names the process it is meant for, which is known only once it runs.
    proc = subprocess.Popen(['sh', '-c', 'LISTEN_PID=$$ LISTEN_FDS=1 exec "$0" "$@" 3<&%d' % held.fileno(), *command],
                            env=env, pass_fds=[held.fileno()], stdin=subprocess.DEVNULL,
                            stdout=open(os.path.join(state, 'service.log'), 'a'), stderr=subprocess.STDOUT, start_new_session=True)
    held.close()
    with open(pid_file, 'w') as f:
        f.write(str(proc.pid))
'''


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def load_gateway():
    import importlib.util
    spec = importlib.util.spec_from_file_location('hermes_buyer_gateway_for_install_test', HERE / 'hermes_buyer_gateway.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class InstallUnits(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home, bin_, self.state = self.tmp / 'home', self.tmp / 'bin', self.tmp / 'state'
        for d in (self.home, bin_, self.state):
            d.mkdir()
        (bin_ / 'curl').write_text(CURL)
        (bin_ / 'systemctl').write_text('#!%s\n%s' % (sys.executable, SYSTEMCTL))
        venv = self.home / '.local/share/dazl-buyer-gateway/venv/bin'
        venv.mkdir(parents=True)
        # The installer makes this environment only when it is missing; this python already has aiohttp.
        (venv / 'python').write_text('#!/bin/sh\nexec %s "$@"\n' % sys.executable)
        for f in (bin_ / 'curl', bin_ / 'systemctl', venv / 'python'):
            f.chmod(0o755)
        self.units = self.home / '.config/systemd/user'
        self.port = free_port()
        self.env = {
            'PATH': '%s:%s' % (bin_, os.environ['PATH']), 'HOME': str(self.tmp), 'DAZL_INSTALL_HOME': str(self.home),
            'DAZL_GATEWAY_PORT': str(self.port), 'GW_SHA': SHA, 'GW_OPS': str(HERE), 'GW_REAL_CURL': shutil.which('curl'),
            'GW_LOG': str(self.state / 'systemctl.log'), 'GW_UNITS': str(self.units), 'GW_STATE': str(self.state),
        }
        self.addCleanup(self.stop_service)

    def stop_service(self):
        pid_file = self.state / 'service.pid'
        if pid_file.exists():
            pid = int(pid_file.read_text())
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def unit(self, name):
        text = (self.units / name).read_text()
        return dict(re.findall(r'(?m)^(\w+)=(.*)$', text))

    def test_the_installed_units_hold_the_port_and_give_running_calls_time_to_finish(self):
        done = subprocess.run(['bash', str(INSTALL)], env=self.env, capture_output=True, text=True, timeout=60)
        log = (self.state / 'service.log').read_text() if (self.state / 'service.log').exists() else ''
        self.assertEqual(done.returncode, 0, done.stderr + log)
        self.assertIn('installed %s; the gateway answers on 127.0.0.1:%d' % (SHA, self.port), done.stdout)

        self.assertEqual(self.unit('dazl-buyer-gateway.socket').get('ListenStream'), '127.0.0.1:%d' % self.port)
        service = self.unit('dazl-buyer-gateway.service')
        self.assertEqual(service.get('Requires'), 'dazl-buyer-gateway.socket')
        self.assertEqual(service.get('KillMode'), 'mixed')
        self.assertGreater(int(service.get('TimeoutStopSec', 0)), load_gateway().DRAIN_MAX_S)

        calls = (self.state / 'systemctl.log').read_text().splitlines()
        self.assertLess(calls.index('start dazl-buyer-gateway.socket'), calls.index('restart dazl-buyer-gateway.service'))


if __name__ == '__main__':
    unittest.main()
