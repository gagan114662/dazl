"""The disposable sandbox the stage-2 agent's terminal and code tools run in. Off unless DAZL_AGENT_SANDBOX=1.

The agent holds a model token, so it runs nothing itself. It gets two tools (ops/agent_sandbox_mcp.py) that send text over
one run's Unix socket to the broker here, outside the agent. The broker runs it with `docker exec` in a throwaway pair of
containers. The agent never sees the Docker socket, and the containers get no mount, no environment and no token.

  netns  holds the network and its firewall (NET_ADMIN, runs nothing else)
  box    joins that network: uid 65534, no capability, read-only root, /scratch in memory

Out: DNS to two public resolvers and TCP 80/443 to public addresses. Everything else is refused by address, after any name
was resolved, so a name that points (or re-points) at a private address changes nothing. IPv6 is off.

Build once:  docker build -t dazl-agent-sandbox -f ops/agent-sandbox.Dockerfile ops/
"""
import contextlib
import ipaddress
import json
import os
import re
import shutil
import socket
import socketserver
import subprocess
import tempfile
import threading
import time
from pathlib import Path

IMAGE = os.environ.get('DAZL_AGENT_SANDBOX_IMAGE') or 'dazl-agent-sandbox'
MEMORY, CPUS, PIDS = '512m', '1', 128
COMMAND_SECONDS, RUN_SECONDS, COMMANDS = 60, 600, 60
OUTPUT, CODE = 14_000, 60_000
RESOLVERS = ('1.1.1.1', '9.9.9.9')
LABEL = 'dazl.agent-sandbox'
# Every IPv4 range that is not the public internet. 100.64/10 also holds some clouds' metadata address.
PRIVATE = ('0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
           '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24',
           '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32')
# Public addresses that are still ours: production. DAZL_AGENT_SANDBOX_DENY replaces this list (names or addresses).
PRODUCTION = 'dazl.ai'
SECRETS = ((re.compile(r'sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[\w-]{10,}'), '[redacted]'),
           (re.compile(r'eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}'), '[redacted]'),
           (re.compile(r'(?i)\b(bearer|basic)\s+[\w.+/=-]{8,}'), r'\1 [redacted]'),
           (re.compile(r'(?<=://)[^/\s"@]+@'), '[redacted]@'),
           (re.compile(r'(?i)((?:token|api_?key|secret|passw(?:or)?d|authorization|cookie|signature)["\']?\s*[=:]\s*["\']?)[^&#\s"\']{6,}'), r'\1[redacted]'))


def enabled(env):
    return env.get('DAZL_AGENT_SANDBOX') == '1'


def redact(text, known):
    for value in known:
        text = text.replace(value, '[redacted]')
    for pattern, replacement in SECRETS:
        text = pattern.sub(replacement, text)
    return text


def denied(env):
    """This host's own addresses and production's. A name that does not resolve stops the run."""
    said = subprocess.run(['ip', '-4', '-o', 'addr', 'show'], capture_output=True, text=True, timeout=10, check=True).stdout
    found = {line.split()[3].split('/')[0] for line in said.splitlines()}
    for name in (env.get('DAZL_AGENT_SANDBOX_DENY') or PRODUCTION).split():
        found |= {info[4][0] for info in socket.getaddrinfo(name, None, socket.AF_INET)}
    return sorted(found)


def firewall(addresses):
    extra = [str(ipaddress.IPv4Network(address)).removesuffix('/32') for address in addresses]  # raises on anything else
    rules = ['set -e', 'iptables -P INPUT DROP', 'iptables -P FORWARD DROP', 'iptables -P OUTPUT DROP',
             'iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT']
    rules += [f'iptables -A OUTPUT -d {net} -j REJECT' for net in (*PRIVATE, *extra)]
    rules += [f'iptables -A OUTPUT -d {resolver} -p {proto} --dport 53 -j ACCEPT' for resolver in RESOLVERS for proto in ('udp', 'tcp')]
    rules += ['iptables -A OUTPUT -p tcp -m multiport --dports 80,443 -j ACCEPT', 'iptables -A OUTPUT -p tcp -j REJECT']
    return '\n'.join(rules)


def netns_argv(name, expires, run_id=''):
    dns = [part for resolver in RESOLVERS for part in ('--dns', resolver)]
    return ['docker', 'run', '-d', '--name', name, '--label', f'{LABEL}.expires={expires}', '--label', f'{LABEL}.run={run_id}', '--network', 'bridge', *dns,
            '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--read-only', '--tmpfs', '/run', '--cap-drop', 'ALL',
            '--cap-add', 'NET_ADMIN', '--security-opt', 'no-new-privileges', '--memory', '64m', '--pids-limit', '16',
            '--log-driver', 'none', '--init']


def sandbox_argv(name, netns, expires, run_id=''):
    return ['docker', 'run', '-d', '--name', name, '--label', f'{LABEL}.expires={expires}', '--label', f'{LABEL}.run={run_id}', '--network', f'container:{netns}',
            '--user', '65534:65534', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
            '--tmpfs', '/scratch:rw,nosuid,nodev,size=256m,mode=1777', '--ipc', 'none', '--memory', MEMORY, '--memory-swap', MEMORY,
            '--cpus', CPUS, '--pids-limit', str(PIDS), '--ulimit', 'nofile=1024:1024', '--ulimit', 'core=0', '--log-driver', 'none',
            '--init', '--workdir', '/scratch', '--env', 'HOME=/scratch', '--env', 'TMPDIR=/scratch', IMAGE, 'sleep', str(RUN_SECONDS)]


def docker(*args, timeout=60):
    return subprocess.run(['docker', *args], capture_output=True, text=True, timeout=timeout)


def reap(now=None):
    """Removes what a broker that died left behind."""
    said = docker('ps', '-a', '--filter', f'label={LABEL}.expires', '--format', '{{.ID}} {{.Label "%s.expires"}}' % LABEL).stdout
    old = [line.split()[0] for line in said.splitlines() if int(line.split()[1]) < (now or time.time())]
    if old:
        docker('rm', '-f', *old)


class Sandbox:
    """One run's sandbox. Nothing is started until the first command."""

    def __init__(self, run_id, log, env=os.environ):
        if not enabled(env):
            raise RuntimeError('the agent sandbox is off (DAZL_AGENT_SANDBOX=1 turns it on)')
        if not re.fullmatch(r'[0-9a-f]{16,64}', run_id):
            raise ValueError('run_id must be hex')
        self.run_id, self.log, self.env = run_id, Path(log), env
        self.net, self.box = f'dazl-sbx-net-{run_id[:24]}', f'dazl-sbx-{run_id[:24]}'
        self.known = [value for name, value in env.items() if re.search('KEY|TOKEN|SECRET|PASSW|CREDENTIAL', name) and len(value) >= 8]
        self.count, self.state, self.timer, self.lock = 0, 'new', None, threading.Lock()

    def write(self, kind, **fields):
        clean = {name: redact(value, self.known) if isinstance(value, str) else value for name, value in fields.items()}
        line = json.dumps({'type': kind, 'run': self.run_id, 'at': round(time.time(), 3), **clean})
        with os.fdopen(os.open(self.log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), 'a') as handle:
            handle.write(line + '\n')

    def start(self):
        reap()
        expires = int(time.time()) + RUN_SECONDS + 60
        addresses = denied(self.env)
        self.write('start', image=IMAGE, memory=MEMORY, cpus=CPUS, pids=PIDS, seconds=RUN_SECONDS, denied=len(PRIVATE) + len(addresses))
        setup = f'{firewall(addresses)}\ntouch /run/ready\nexec sleep {RUN_SECONDS + 30}'
        self.launch(netns_argv(self.net, expires, self.run_id) + [IMAGE, 'sh', '-c', setup])
        self.wait_for_firewall()  # nothing of the agent's runs before the rules are in
        self.launch(sandbox_argv(self.box, self.net, expires, self.run_id))
        self.timer = threading.Timer(RUN_SECONDS, self.destroy)  # the sandbox's own clock can be stopped from inside
        self.timer.daemon = True
        self.timer.start()

    def launch(self, argv):
        done = subprocess.run(argv, capture_output=True, text=True, timeout=120)
        if done.returncode:
            raise RuntimeError(f'sandbox did not start: {done.stderr.strip()[:300]}')

    def wait_for_firewall(self):
        for _ in range(50):
            if docker('exec', self.net, 'test', '-f', '/run/ready').returncode == 0:
                return
            time.sleep(0.2)
        raise RuntimeError('sandbox firewall did not come up')

    def destroy(self):
        docker('rm', '-f', self.box, self.net)

    def run(self, tool, code, seconds=COMMAND_SECONDS):
        with self.lock:
            if self.state == 'closed':
                return refusal('the run is over')
            if self.count >= COMMANDS:
                return refusal('command limit reached')
            if tool not in ('terminal', 'python') or not isinstance(code, str) or len(code) > CODE:
                return refusal('unsupported request')
            if self.state == 'new':
                try:
                    self.start()
                except Exception as error:
                    self.state = 'closed'
                    self.destroy()
                    self.write('end', commands=0, reason=f'start_failed: {error}')
                    return refusal('the sandbox could not start')
                self.state = 'up'
            self.count += 1
            seconds = max(1, min(int(seconds), COMMAND_SECONDS))
            self.write('command', n=self.count, tool=tool, code=code)
            began = time.monotonic()
            result = self.execute(('python3', '-') if tool == 'python' else ('sh', '-s'), code, seconds)
            took = time.monotonic() - began
            result['timed_out'] = result['exit_code'] != 0 and took >= seconds
            self.write('result', n=self.count, ms=round(took * 1000), **result)
            return result

    def execute(self, program, code, seconds):
        argv = ['docker', 'exec', '-i', self.box, 'timeout', '-s', 'KILL', str(seconds), *program]
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        kept = {'stdout': bytearray(), 'stderr': bytearray()}

        def drain(name, stream):
            for chunk in iter(lambda: stream.read(65536), b''):
                kept[name] += chunk[:OUTPUT - len(kept[name])]  # the rest is read and dropped

        def feed():
            with contextlib.suppress(OSError):
                process.stdin.write(code.encode())
                process.stdin.close()

        threads = [threading.Thread(target=drain, args=(name, getattr(process, name)), daemon=True) for name in kept]
        threads.append(threading.Thread(target=feed, daemon=True))
        for thread in threads:
            thread.start()
        try:
            exit_code = process.wait(timeout=seconds + 10)
        except subprocess.TimeoutExpired:  # the limit inside was evaded: the whole sandbox goes
            self.destroy()
            process.kill()
            exit_code = None
        for thread in threads:
            thread.join(timeout=5)
        for stream in (process.stdout, process.stderr):
            stream.close()
        return {'exit_code': exit_code, **{name: bytes(value).decode('utf-8', 'replace') for name, value in kept.items()}}

    def close(self):
        with self.lock:
            if self.state == 'closed':
                return
            if self.timer:
                self.timer.cancel()
            if self.state == 'up':
                self.destroy()
                self.write('end', commands=self.count)
            self.state = 'closed'


def refusal(why):
    return {'exit_code': None, 'stdout': '', 'stderr': why, 'timed_out': False}


class Broker(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def __init__(self, path, box):
        self.box = box

        class Handler(socketserver.StreamRequestHandler):
            timeout = 30

            def handle(handler):
                try:
                    ask = json.loads(handler.rfile.readline(CODE * 7))
                    answer = box.run(ask['tool'], ask['code'])
                except (ValueError, KeyError, TypeError):
                    answer = refusal('unsupported request')
                handler.wfile.write(json.dumps(answer).encode() + b'\n')

        super().__init__(str(path), Handler)


@contextlib.contextmanager
def tools(run_id, log, env=os.environ):
    """What one agent run needs, or None when the switch is off. Everything is destroyed on the way out.

    socket: bind into the agent's unit and name in DAZL_SANDBOX_SOCKET. server: the MCP server to run there.
    """
    if not enabled(env):
        yield None
        return
    box = Sandbox(run_id, log, env)
    folder = Path(tempfile.mkdtemp(prefix='dazl-sbx-'))  # 0700: no other account on the host reaches the socket
    path = folder / 'sock'
    broker = Broker(path, box)
    os.chmod(path, 0o666)  # the agent runs as its own throwaway user; only the bound socket is visible to it
    threading.Thread(target=broker.serve_forever, daemon=True).start()
    try:
        yield {'socket': str(path), 'server': str(Path(__file__).resolve().parent / 'agent_sandbox_mcp.py'),
               'allowed_tools': ['mcp__sandbox__terminal', 'mcp__sandbox__run_python']}
    finally:
        broker.shutdown()
        broker.server_close()
        box.close()
        shutil.rmtree(folder, ignore_errors=True)
