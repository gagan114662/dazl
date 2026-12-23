"""Stage 2 worker: the agent's tools and limits, one run per search, honest failure. No model, no network outside loopback."""
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock
from pathlib import Path

import agent_reader_mcp
import agent_worker

KEY = 'a' * 64
COMPANY = {'id': 'c1', 'name': 'Harbour Dental', 'website': 'https://harbourdental.example.com/', 'city': 'Halifax', 'region': 'NS', 'country': 'CA'}
JOB = {'key': KEY, 'tenant': 'e' * 64, 'request': 'dentists in Halifax', 'companies': [COMPANY]}
TOKEN = 't' * 32


def stream(text, **extra):
    return '{"type":"system"}\n' + json.dumps({'type': 'result', 'subtype': 'success', 'is_error': False, 'result': text, 'num_turns': 7, 'total_cost_usd': 0.4, **extra})


class Limits(unittest.TestCase):
    def test_the_agent_has_search_and_page_reading_only(self):
        argv = agent_worker.sandbox('unit', '/bin/claude', '/tmp/tok', agent_worker.caps({}), 'prompt')
        script = argv[-1]
        self.assertIn('--tools WebSearch --allowedTools WebSearch mcp__reader__read_page', script)
        for flag in ('--strict-mcp-config', '--permission-mode dontAsk', '--setting-sources ""', '--no-session-persistence', '--max-turns 40', '--max-budget-usd 1.5'):
            self.assertIn(flag, script)
        for wall in ('DynamicUser=yes', 'ProtectHome=tmpfs', 'ProtectSystem=strict', 'RuntimeMaxSec=600', 'MemoryMax=2G', 'NoNewPrivileges=yes'):
            self.assertIn(wall, argv)
        self.assertTrue(any(a.startswith('IPAddressDeny=127.0.0.0/8') for a in argv))
        self.assertNotIn('ANTHROPIC_API_KEY', ' '.join(argv))

    def test_settings_can_lower_the_caps_and_never_pass_the_ceilings(self):
        self.assertEqual(agent_worker.caps({}), {'usd': 1.5, 'turns': 40, 'seconds': 600})
        self.assertEqual(agent_worker.caps({'DAZL_STAGE2_MAX_USD': '0.5', 'DAZL_STAGE2_MAX_TURNS': '10', 'DAZL_STAGE2_MAX_SECONDS': '60'}), {'usd': 0.5, 'turns': 10, 'seconds': 60})
        self.assertEqual(agent_worker.caps({'DAZL_STAGE2_MAX_USD': '900', 'DAZL_STAGE2_MAX_TURNS': '9000', 'DAZL_STAGE2_MAX_SECONDS': '9999'}), {'usd': 5, 'turns': 60, 'seconds': 600})
        self.assertEqual(agent_worker.caps({'DAZL_STAGE2_MAX_USD': 'inf', 'DAZL_STAGE2_MAX_TURNS': '-1', 'DAZL_STAGE2_MAX_SECONDS': 'x'}), {'usd': 1.5, 'turns': 40, 'seconds': 600})

    def test_a_job_is_checked_before_anything_runs(self):
        self.assertEqual(agent_worker.checked(JOB)['key'], KEY)
        for bad in (None, {}, {**JOB, 'key': '../x'}, {**JOB, 'tenant': '../x'}, {**JOB, 'companies': []}, {**JOB, 'companies': [COMPANY] * 11},
                    {**JOB, 'companies': [{**COMPANY, 'website': 'file:///etc/passwd'}]}, {**JOB, 'request': 'x' * 5000}):
            self.assertIsNone(agent_worker.checked(bad))

    def test_the_answer_is_read_or_the_run_has_failed(self):
        done = agent_worker.outcome(stream('```json\n{"leads":[{"id":"c1"}]}\n```'))
        self.assertEqual((done['state'], done['leads'], done['turns'], done['cost_usd']), ('done', [{'id': 'c1'}], 7, 0.4))
        for broken in ('', 'not json', stream('I could not'), stream('{"leads":[]}', is_error=True), stream('{"leads":[]}', subtype='error_max_budget_usd')):
            self.assertEqual(agent_worker.outcome(broken)['state'], 'failed', broken)

    def test_the_page_reader_refuses_addresses_that_are_not_public(self):
        for url in ('http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd', 'http://10.0.0.1/'):
            with self.assertRaises(ValueError):
                agent_reader_mcp.public(url)


class Service(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.TemporaryDirectory()
        self.addCleanup(self.state.cleanup)
        self.release = threading.Event()
        self.runs = []

        def run(job, caps, trace):
            self.runs.append(job['key'])
            self.release.wait(5)
            return {'state': 'done', 'leads': [{'id': 'c1'}]}
        self.server = agent_worker.server(TOKEN, Path(self.state.name), run, port=0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.release.set)

    def call(self, path, body=None, token=TOKEN):
        request = urllib.request.Request(f'http://127.0.0.1:{self.server.server_address[1]}{path}', data=None if body is None else json.dumps(body).encode(),
                                         headers={'Authorization': 'Bearer ' + token})
        try:
            with urllib.request.urlopen(request, timeout=5) as answer:
                return answer.status, json.load(answer)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    def settle(self):
        self.release.set()
        for thread in threading.enumerate():
            if thread.name == 'stage2-run':
                thread.join(5)

    def test_a_caller_without_the_token_gets_nothing(self):
        self.assertEqual(self.call('/enrich', JOB, token='wrong')[0], 401)
        self.assertEqual(self.call(f'/enrich/{KEY}', token='')[0], 401)
        self.assertEqual(self.runs, [])

    def test_one_run_for_a_search_and_one_run_at_a_time(self):
        self.assertEqual(self.call(f'/enrich/{KEY}')[0], 404)
        self.assertEqual(self.call('/enrich', JOB), (202, {'state': 'running'}))
        self.assertEqual(self.call('/enrich', JOB), (202, {'state': 'running'}))
        self.assertEqual(self.call('/enrich', {**JOB, 'key': 'b' * 64})[0], 429)
        self.settle()
        status, body = self.call(f'/enrich/{KEY}')
        self.assertEqual((status, body['state'], body['companies'][0]['id']), (200, 'done', 'c1'))
        trace = Path(self.state.name) / 'traces' / JOB['tenant'] / f'{KEY}.jsonl'
        self.assertEqual([json.loads(line)['type'] for line in trace.read_text().splitlines()], ['run_start', 'run_end'])
        self.assertEqual(self.call('/enrich', JOB)[1], {'state': 'done'})
        self.assertEqual(self.runs, [KEY], 'a search is paid for once')

    def test_a_run_cut_by_a_restart_is_failed_and_never_run_again(self):
        agent_worker.save(Path(self.state.name), KEY, {'state': 'running', 'companies': [COMPANY]})
        self.assertEqual(self.call(f'/enrich/{KEY}')[1]['state'], 'failed')
        self.assertEqual(self.call('/enrich', JOB)[1], {'state': 'failed'})
        self.assertEqual(self.runs, [])



class Sandbox(unittest.TestCase):
    """DAZL_AGENT_SANDBOX=1 adds terminal and run_python (ops/agent_sandbox.py); without it the run is as before."""

    def dispatch(self, env):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        (Path(home.name) / '.claude').mkdir()
        (Path(home.name) / '.claude/.credentials.json').write_text(json.dumps({'claudeAiOauth': {'accessToken': 'x' * 40}}))
        trace = agent_worker.Trace(Path(home.name), JOB['tenant'], KEY)
        seen = {}

        def follow(argv, seconds, trace, stop):
            seen['argv'] = argv
            seen['system'] = next(Path(a.split()[-1].split(':')[0]) for a in argv if a.startswith('BindReadOnlyPaths=')
                                  for a in [a[:a.index(':/run/agent/system.txt') + len(':/run/agent/system.txt')]]).read_text()
            seen['sockets'] = [Path(part.split(':')[0]) for a in argv if a.startswith('BindReadOnlyPaths=')
                               for part in a.split('=', 1)[1].split() if part.endswith(':/run/agent/sandbox.sock')]
            seen['live'] = [path.is_socket() for path in seen['sockets']]
            return 0, stream('{"leads":[]}'), ''

        with mock.patch.dict(os.environ, {'HOME': home.name}), mock.patch.object(agent_worker, 'follow', follow), \
                mock.patch.object(agent_worker.shutil, 'which', return_value='/bin/claude'), \
                mock.patch.object(agent_worker.subprocess, 'run', return_value=mock.Mock(stdout='')):
            self.assertEqual(agent_worker.run_agent(JOB, agent_worker.caps({}), trace, env)['state'], 'done')
        return seen

    def test_off_the_agent_has_no_terminal(self):
        for env in ({}, {'DAZL_AGENT_SANDBOX': '0'}):
            seen = self.dispatch(env)
            self.assertNotIn('sandbox', ' '.join(seen['argv']))
            self.assertIn('--allowedTools WebSearch mcp__reader__read_page --permission-mode', seen['argv'][-1])
            self.assertEqual(seen['system'], agent_worker.SYSTEM)

    def test_on_the_agent_has_the_two_tools_over_one_socket_that_ends_with_the_run(self):
        seen = self.dispatch({'DAZL_AGENT_SANDBOX': '1'})
        argv = seen['argv']
        self.assertIn('--tools WebSearch --allowedTools WebSearch mcp__reader__read_page mcp__sandbox__terminal mcp__sandbox__run_python --', argv[-1])
        servers = json.loads(next(a for a in argv if a.startswith('--setenv=MCP=')).split('=', 2)[2])['mcpServers']
        self.assertEqual(servers['sandbox'], {'command': '/usr/bin/python3', 'args': ['/run/agent/sandbox_mcp.py'],
                                              'env': {'DAZL_SANDBOX_SOCKET': '/run/agent/sandbox.sock'}})
        self.assertTrue(any('agent_sandbox_mcp.py:/run/agent/sandbox_mcp.py' in a for a in argv))
        self.assertEqual(seen['live'], [True])
        self.assertFalse(seen['sockets'][0].exists())
        self.assertIn('run_python', seen['system'])
        self.assertNotIn('Your only tools are WebSearch and read_page', seen['system'])
        self.assertIn('InaccessiblePaths=-/run/docker.sock -/run/containerd', argv)


def assistant(message, tool_id, name, args, usage):
    return json.dumps({'type': 'assistant', 'message': {'id': message, 'usage': usage, 'content': [{'type': 'tool_use', 'id': tool_id, 'name': name, 'input': args}]}})


def answered(tool_id, content, error=False):
    return json.dumps({'type': 'user', 'message': {'content': [{'type': 'tool_result', 'tool_use_id': tool_id, 'content': content, 'is_error': error}]}})


class Trace(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name)
        self.now = 100.0
        self.trace = agent_worker.Trace(self.state, 'e' * 64, KEY, ['sk-secret-token'], clock=lambda: self.now)

    def records(self):
        return [json.loads(line) for line in self.trace.path.read_text().splitlines()]

    def test_one_private_file_for_a_search_in_its_tenants_own_folder(self):
        self.trace.write('run_start')
        self.assertEqual(self.trace.path, self.state / 'traces' / ('e' * 64) / f'{KEY}.jsonl')
        self.assertEqual(self.trace.path.stat().st_mode & 0o777, 0o600)
        for folder in (self.trace.path.parent, self.trace.path.parent.parent):
            self.assertEqual(folder.stat().st_mode & 0o777, 0o700)

    def test_each_step_has_tool_arguments_error_and_duration_and_each_turn_its_tokens(self):
        usage = {'input_tokens': 900, 'output_tokens': 40, 'cache_read_input_tokens': 5}
        self.trace.feed(assistant('m1', 't1', 'mcp__reader__read_page', {'url': 'https://a.example.com/team'}, usage))
        self.trace.feed(assistant('m1', 't2', 'WebSearch', {'query': 'a dental'}, usage))  # same model turn, counted once
        self.now += 2.5
        self.trace.feed(answered('t1', [{'type': 'text', 'text': 'could not read: HTTPError: 403'}], True))
        self.now += 1
        self.trace.feed(answered('t2', 'private page text'))
        turn, first, second = self.records()
        self.assertEqual((turn['type'], turn['input_tokens'], turn['output_tokens'], turn['cache_read_input_tokens']), ('turn', 900, 40, 5))
        self.assertEqual((first['tool'], first['args'], first['error'], first['ms']), ('mcp__reader__read_page', {'url': 'https://a.example.com/team'}, 'could not read: HTTPError: 403', 2500))
        self.assertEqual((second['tool'], second['error'], second['ms']), ('WebSearch', None, 3500))
        self.assertNotIn('private page text', self.trace.path.read_text())

    def test_a_failed_sandbox_command_leaves_its_exit_line_and_not_its_output(self):
        self.trace.feed(assistant('m1', 't1', 'mcp__sandbox__terminal', {'code': 'false'}, {}))
        self.trace.feed(answered('t1', 'exit 1\nprivate page text', True))
        self.assertEqual(self.records()[-1]['error'], 'exit 1')
        self.assertNotIn('private page text', self.trace.path.read_text())

    def test_a_cut_run_shows_the_step_it_died_in_and_why(self):
        self.trace.feed(assistant('m1', 't1', 'WebSearch', {'query': 'q'}, {}))
        self.now += 9
        self.trace.close({'state': 'failed', 'reason': 'time_limit'})
        step, end = self.records()[-2:]
        self.assertEqual((step['tool'], step['error'], step['ms']), ('WebSearch', 'no result before the run ended', 9000))
        self.assertEqual((end['type'], end['state'], end['reason'], end['ms']), ('run_end', 'failed', 'time_limit', 9000))

    def test_no_secret_is_written(self):
        self.trace.feed(assistant('m1', 't1', 'mcp__reader__read_page', {'url': 'https://u:pw123@a.example.com/?api_key=abc999&page=2'}, {}))
        self.trace.feed(answered('t1', 'bad sk-secret-token Bearer zzz888 sk-ant-oat01-QQQ_q', True))
        text = self.trace.path.read_text()
        for secret in ('sk-secret-token', 'pw123', 'abc999', 'zzz888', 'sk-ant-oat01'):
            self.assertNotIn(secret, text)
        self.assertIn('page=2', text)

    def test_the_run_is_read_as_it_happens_and_stopped_at_its_time_limit(self):
        script = 'import sys,time; print(sys.argv[1], flush=True); time.sleep(30)'
        argv = [sys.executable, '-c', script, assistant('m1', 't1', 'WebSearch', {'query': 'q'}, {})]
        stopped = []
        code, output, _ = agent_worker.follow(argv, 1, self.trace, lambda: stopped.append(1))
        self.assertIsNone(code)
        self.assertEqual(stopped, [1])
        self.assertIn('WebSearch', output)
        self.assertEqual(self.records()[0]['type'], 'turn')


if __name__ == '__main__':
    unittest.main()
