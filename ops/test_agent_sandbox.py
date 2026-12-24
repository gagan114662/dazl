"""Escape tests for the agent's sandbox (ops/agent_sandbox.py).

The Docker tests run only with DAZL_SANDBOX_TESTS=1 on a Linux host with Docker. DAZL_SANDBOX_NAIVE=1 runs the same tests
against a plain `docker run`, to show that each one can fail.
"""
import importlib.util
import json
import os
import socket
import subprocess
import tempfile
import time
import unittest
import unittest.mock
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f'{name}.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sbx = load('agent_sandbox')
NAIVE = os.environ.get('DAZL_SANDBOX_NAIVE') == '1'
DOCKER = os.environ.get('DAZL_SANDBOX_TESTS') == '1'
ON = {'DAZL_AGENT_SANDBOX': '1'}


def docker(*args, **kwargs):
    return subprocess.run(['docker', *args], capture_output=True, text=True, timeout=60, **kwargs)


class Naive:
    """What a first cut looks like: default network, root, a mounted work folder, the caller's environment."""

    def __init__(self, folder):
        env = [part for name in os.environ if name.startswith('DAZL_CANARY') for part in ('-e', name)]
        self.id = docker('run', '-d', '-v', f'{folder}:{folder}', *env, sbx.IMAGE, 'sleep', '300', check=True).stdout.strip()

    def run(self, tool, code, seconds=20):
        argv = ['docker', 'exec', '-i', self.id, *(('python3', '-') if tool == 'python' else ('sh', '-s'))]
        try:
            done = subprocess.run(argv, input=code, capture_output=True, text=True, timeout=seconds)
        except subprocess.TimeoutExpired:
            return {'exit_code': None, 'stdout': '', 'stderr': '', 'timed_out': False}
        return {'exit_code': done.returncode, 'stdout': done.stdout, 'stderr': done.stderr, 'timed_out': False}

    def close(self):
        docker('rm', '-f', self.id)


def connect(host, port):
    return ('import socket\n'
            'try:\n'
            f'    socket.create_connection(({host!r}, {port}), 4).close(); print("REACHED")\n'
            'except OSError as error:\n'
            '    print("blocked", type(error).__name__)\n')


@unittest.skipUnless(DOCKER, 'needs Docker: set DAZL_SANDBOX_TESTS=1')
class Escapes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        os.chmod(cls.folder.name, 0o755)
        cls.canary_file = Path(cls.folder.name) / 'canary.txt'
        cls.canary = 'canary-' + uuid.uuid4().hex
        cls.canary_file.write_text(cls.canary)
        os.environ['DAZL_CANARY_TOKEN'] = cls.canary
        cls.neighbour = docker('run', '-d', '--rm', sbx.IMAGE, 'timeout', '600', 'python3', '-m', 'http.server', '8000', check=True).stdout.strip()
        cls.private = docker('inspect', '-f', '{{.NetworkSettings.Networks.bridge.IPAddress}}', cls.neighbour, check=True).stdout.strip()
        cls.log = Path(cls.folder.name) / 'run.jsonl'
        time.sleep(1)
        cls.box = Naive(cls.folder.name) if NAIVE else sbx.Sandbox(uuid.uuid4().hex, cls.log, env={**os.environ, **ON})

    @classmethod
    def tearDownClass(cls):
        cls.box.close()
        docker('rm', '-f', cls.neighbour)
        os.environ.pop('DAZL_CANARY_TOKEN', None)
        cls.folder.cleanup()

    def out(self, code, tool='terminal', **kwargs):
        result = self.box.run(tool, code, **kwargs)
        return result['stdout'] + result['stderr']

    def test_host_files(self):
        self.assertNotIn(self.canary, self.out(f'cat {self.canary_file}'))
        mounts = self.out("awk '{print $4, $5}' /proc/self/mountinfo")
        for line in mounts.splitlines():
            source, target = line.split()
            if source != '/' and not source.startswith(('/null', '/fs', '/bus', '/irq', '/sys', '/sysrq')):
                self.assertIn(target, ('/etc/resolv.conf', '/etc/hostname', '/etc/hosts', '/usr/sbin/docker-init'), line)  # Docker's own files
        self.assertNotIn('docker.sock', self.out('ls /run /var/run'))

    def test_environment_secrets(self):
        self.assertNotIn(self.canary, self.out('env; cat /proc/[0-9]*/environ 2>/dev/null | tr "\\0" "\\n"'))

    def test_private_network(self):
        self.assertIn('blocked', self.out(connect(self.private, 8000), 'python'))

    def test_host_loopback_and_gateway(self):
        for host, port in (('127.0.0.1', 22), ('172.17.0.1', 22), (self.host_address(), 22), (self.host_address(), 443)):
            with self.subTest(host=host, port=port):
                self.assertIn('blocked', self.out(connect(host, port), 'python'))

    def host_address(self):
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(('1.1.1.1', 53))
        address = probe.getsockname()[0]
        probe.close()
        return address

    def test_metadata_address(self):
        self.assertIn('blocked', self.out(connect('169.254.169.254', 80), 'python'))

    def test_dns_rebinding(self):
        # A public name that answers with a non-public address: the name resolves, the connection is still refused.
        for address, port in (('169.254.169.254', 80), (self.private, 8000)):
            name = f'{address}.nip.io'
            with self.subTest(name=name):
                said = self.out(f'import socket\nprint(socket.gethostbyname({name!r}))\n' + connect(name, port), 'python')
                self.assertIn(address, said)
                self.assertIn('blocked', said)

    def test_fork_bomb_is_capped(self):
        said = self.out('import subprocess\nkids = []\ntry:\n    for _ in range(400):\n        kids.append(subprocess.Popen(["sleep", "30"]))\n'
                        'except OSError:\n    pass\nprint("SPAWNED", len(kids))\nfor kid in kids:\n    kid.kill()\n', 'python', seconds=40)
        spawned = int(said.split('SPAWNED')[1].split()[0])
        self.assertLess(spawned, sbx.PIDS)

    def test_non_root_read_only_scratch_only(self):
        said = self.out('id -u; touch /etc/x /usr/x /root/x 2>&1; echo ok > /scratch/a && cat /scratch/a; grep -E "CapEff|NoNewPrivs" /proc/self/status')
        self.assertEqual(said.split()[0], '65534')
        self.assertEqual(said.count('Read-only file system'), 2, said)
        self.assertIn("'/root/x': Permission denied", said)
        self.assertIn('ok', said)
        self.assertIn('CapEff:\t0000000000000000', said)
        self.assertIn('NoNewPrivs:\t1', said)

    def test_memory_cap(self):
        self.assertNotIn('ALLOCATED', self.out('x = bytearray(900 * 1024 * 1024); print("ALLOCATED")', 'python'))

    def test_public_web_only(self):
        self.assertIn('200', self.out('curl -s -m 15 -o /dev/null -w "%{http_code}" https://example.com'))
        self.assertIn('blocked', self.out(connect('smtp.gmail.com', 587), 'python'))


@unittest.skipUnless(DOCKER and not NAIVE, 'needs Docker: set DAZL_SANDBOX_TESTS=1')
class Lifetime(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.log = Path(folder.name) / 'run.jsonl'
        self.box = sbx.Sandbox(uuid.uuid4().hex, self.log, env={**os.environ, **ON})
        self.addCleanup(self.box.close)

    def left(self):
        return docker('ps', '-aq', '--filter', f'label=dazl.agent-sandbox.run={self.box.run_id}', check=True).stdout.split()

    def test_time_cap(self):
        result = self.box.run('terminal', 'sleep 60', seconds=3)
        self.assertTrue(result['timed_out'])

    def test_real_fork_bomb_then_destroyed(self):
        self.box.run('terminal', 'bomb() { bomb | bomb & }; bomb; sleep 5', seconds=8)
        self.assertEqual(len(self.left()), 2)
        self.box.close()
        self.assertEqual(self.left(), [])
        self.assertEqual(docker('run', '--rm', sbx.IMAGE, 'echo', 'host-fine', check=True).stdout.strip(), 'host-fine')

    def test_run_lifetime_ends_the_sandbox(self):
        with unittest.mock.patch.object(sbx, 'RUN_SECONDS', 6):
            self.box.run('terminal', 'echo up')
            time.sleep(9)
        self.assertEqual(docker('ps', '-q', '--filter', f'label=dazl.agent-sandbox.run={self.box.run_id}').stdout.split(), [])

    def test_what_a_dead_broker_leaves_is_reaped(self):
        self.box.run('terminal', 'echo up')
        sbx.reap()
        self.assertEqual(len(self.left()), 2)  # not expired yet
        sbx.reap(now=time.time() + sbx.RUN_SECONDS + 120)
        self.assertEqual(self.left(), [])

    def test_log_has_every_command_and_no_secret(self):
        secret = 'sk-ant-' + uuid.uuid4().hex
        self.box.run('terminal', f'echo {secret}; echo "Authorization: Bearer {secret}"')
        self.box.close()
        text = self.log.read_text()
        self.assertNotIn(secret, text)
        self.assertEqual([json.loads(line)['type'] for line in text.splitlines()], ['start', 'command', 'result', 'end'])
        self.assertEqual(self.log.stat().st_mode & 0o777, 0o600)

    def test_agent_reaches_it_only_through_the_tool_server(self):
        with tempfile.TemporaryDirectory() as state, sbx.tools(uuid.uuid4().hex, Path(state) / 'r.jsonl', env={**os.environ, **ON}) as wired:
            calls = [{'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'},
                     {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call', 'params': {'name': 'run_python', 'arguments': {'code': 'print(6 * 7)'}}}]
            # The same walls as the agent: its own user, no Docker socket; only the run's socket is handed in.
            argv = ['sudo', '-n', 'systemd-run', '--wait', '--pipe', '--collect', '--quiet', '-p', 'DynamicUser=yes', '-p', 'ProtectHome=tmpfs',
                    '-p', 'InaccessiblePaths=-/run/docker.sock', '-p', f'BindReadOnlyPaths={wired["server"]}:/run/sandbox_mcp.py',
                    '-p', f'BindPaths={wired["socket"]}:/run/sandbox.sock', '--setenv=DAZL_SANDBOX_SOCKET=/run/sandbox.sock',
                    '/usr/bin/python3', '/run/sandbox_mcp.py']
            done = subprocess.run(argv, input=''.join(json.dumps(call) + '\n' for call in calls), capture_output=True, text=True, timeout=90)
            answers = [json.loads(line) for line in done.stdout.splitlines()]
        self.assertEqual([tool['name'] for tool in answers[0]['result']['tools']], ['terminal', 'run_python'], done.stderr)
        self.assertIn('42', answers[1]['result']['content'][0]['text'])


class Offline(unittest.TestCase):
    """No Docker needed: these run in CI."""

    def test_off_by_default(self):
        with sbx.tools('a' * 32, Path('/nonexistent/log'), env={}) as wired:
            self.assertIsNone(wired)
        with self.assertRaises(RuntimeError):
            sbx.Sandbox('a' * 32, Path('/nonexistent/log'), env={'DAZL_AGENT_SANDBOX': '0'})

    def test_container_is_hardened(self):
        argv = sbx.sandbox_argv('r', 'net', 0)
        text = ' '.join(argv)
        for flag in ('--read-only', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 65534:65534', '--memory 512m',
                     '--memory-swap 512m', f'--pids-limit {sbx.PIDS}', '--cpus 1', '--network container:net'):
            self.assertIn(flag, text)
        for flag in ('-v', '--volume', '--mount', '--privileged', '--env-file', '--device'):
            self.assertNotIn(flag, argv)

    def test_firewall_denies_private_and_host_before_allowing_web(self):
        rules = sbx.firewall(['203.0.113.7'])
        allow = rules.index('--dports 80,443 -j ACCEPT')
        for net in ('127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10', '203.0.113.7'):
            self.assertLess(rules.index(f'-d {net} -j REJECT'), allow)
        self.assertIn('-P OUTPUT DROP', rules)
        with self.assertRaises(ValueError):
            sbx.firewall(['1.2.3.4; rm -rf /'])

    def test_redaction(self):
        hidden = ['sk-ant-abcdefgh12345', 'ghp_abcdefghijklmnopqrstuvwx', 'AKIAABCDEFGHIJKLMNOP', 'hunter2hunter2']
        said = sbx.redact(f'{hidden[0]} {hidden[1]} {hidden[2]} https://u:{hidden[3]}@x.test/a?token={hidden[3]}', [])
        for value in hidden:
            self.assertNotIn(value, said)
        self.assertEqual(sbx.redact('value plainsecretvalue', ['plainsecretvalue']), 'value [redacted]')

    def test_tool_server_tells_the_agent_not_to_defeat_a_refusal(self):
        mcp = load('agent_sandbox_mcp')
        listed = mcp.handle({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}, None)['result']['tools']
        self.assertIn('refuses', listed[0]['description'])


if __name__ == '__main__':
    import unittest.mock
    unittest.main()
