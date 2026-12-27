"""Issue #2722: replay the Pi SessionManager record, not a Codex CLI rollout."""

from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from textwrap import dedent
import unittest
from unittest.mock import Mock

from codex_agent_steps import read_codex, saved_session_id
from export_codex_session_steps import Session, export_linux, export_mac, export_sessions

AT = 1_798_310_000_000
HEADER = b'{"type":"session","version":3,"id":"445a45fa-6fb9-485c-a6a8-07a62d0521e0"}\n'
# Infinitary 0.8.21, unansweredCalls.ts: the persisted stand-in sets isError even though the outcome is unknown.
SAVED_INTERRUPTION = ('No result was saved for this call: the app stopped while it was running, so its outcome is unknown. '
                      'It may have taken effect. Check whether it did before repeating it.')


def saved(entry_id, message):
    return json.dumps({'type': 'message', 'id': entry_id, 'message': message}).encode() + b'\n'


def assistant(*calls, provider='openai-codex', entry_id='4c285fa0'):
    return saved(entry_id, {'role': 'assistant', 'timestamp': AT, 'provider': provider, 'content': [
        {'type': 'toolCall', 'id': call_id, 'name': name, 'arguments': {'command': 'git status --short'}}
        for call_id, name in calls
    ]})


def result(entry_id, call_id, body, *, failed=False):
    return saved(entry_id, {'role': 'toolResult', 'toolCallId': call_id, 'isError': failed, 'timestamp': AT + 1500,
                            'content': [{'type': 'text', 'text': body}]})


class AgentStepsTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / '2026-12-26T18-33-20-000Z_session.jsonl'
        self.span = Mock(side_effect=lambda *args: {'span': {}})


    def read(self, offset=0, now=AT / 1000 + 2):
        with self.path.open('rb') as session:
            return read_codex(session, offset, session_id=saved_session_id(session), task_id='e6df149d',
                              run='DAZL-123', span=self.span, error_type=lambda text: '', now=now)

    def test_2722_completed_calls_use_task_trace_and_protocol_status_without_raw_text(self):
        self.path.write_bytes(
            HEADER + assistant(('call_Qm3t|fc_0a1b', 'bash'), ('call_2|fc_2', 'read'), ('call_3|fc_3', 'read'))
            + result('9d49e0ab', 'call_2|fc_2', 'working tree clean')
            + result('8cb0ca62', 'call_Qm3t|fc_0a1b', 'exit 1\ngh: HTTP 401: Bad credentials (private diagnostic)')
            + result('038a915b', 'call_3|fc_3', 'Could not open private file', failed=True))
        rows, offset = self.read()
        self.assertEqual(len(rows), 3)
        self.assertEqual(offset, self.path.stat().st_size)
        read, bash, failure = (call.args for call in self.span.call_args_list)
        self.assertEqual(bash[:2], ('infinitary-agents', 'task e6df149d'))
        self.assertEqual(bash[3:5], ('tool Bash', 1_798_310_000.0))
        self.assertEqual(bash[5], {'run': 'DAZL-123', 'source': 'agent-session', 'gen_ai.provider.name': 'openai-codex',
                                   'shell.exit_code': 1, 'http.response.status_code': 401})
        self.assertEqual(bash[6:], ('', 1_798_310_001.5))
        self.assertEqual(read[3], 'tool Read')
        self.assertEqual(failure[6], '')
        self.assertEqual([row['span']['status'] for row in rows], [{'code': 1}, {'code': 2}, {'code': 2}])

    def test_2722_revisit_partial_pairs_without_counting_a_call_twice(self):
        prompt = saved('6dcd26bd', {'role': 'user', 'timestamp': AT, 'content': 'Read the diff'})
        second = result('eff7c4c0', 'call_waiting', 'exit 0\nworking tree clean')
        initial = HEADER + prompt + assistant(('call_done', 'read'), ('call_waiting', 'bash')) + result('66bf0d88', 'call_done', 'read')
        self.path.write_bytes(initial + second[:-1])
        rows, offset = self.read()
        self.assertEqual((len(rows), offset), (1, len(HEADER + prompt)))
        first_key = self.span.call_args.args[2]
        self.span.reset_mock()
        moved = self.path.parent / 'resumed' / self.path.name
        moved.parent.mkdir()
        moved.write_bytes(initial + second)
        self.path = moved
        rows, offset = self.read(offset)
        self.assertEqual((len(rows), offset), (2, self.path.stat().st_size))
        keys = [call.args[2] for call in self.span.call_args_list]
        self.assertEqual(keys[0], first_key)
        self.assertNotEqual(keys[1], first_key)
        self.assertEqual(self.read(offset), ([], offset))

    def test_review_2739_background_receipt_is_not_a_completed_shell_result(self):
        receipt = ('Still running as background job e242a9bc; you will receive the result when it exits.'
                   ' Output so far:\nHTTP 401')
        self.path.write_bytes(HEADER + assistant(('call_bg|fc_1', 'bash')) + result('3cf37b43', 'call_bg|fc_1', receipt))
        rows, offset = self.read()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['span'].get('status'), {'code': 0})
        args = self.span.call_args.args
        self.assertEqual(args[3], 'tool Bash')
        self.assertEqual(args[5]['outcome_reason'], 'background')
        self.assertNotIn('http.response.status_code', args[5])
        self.assertNotIn('output', args[5])
        self.assertEqual(args[6], '')
        self.assertEqual(offset, self.path.stat().st_size)

    def test_review_2739_interruption_is_not_a_tool_failure(self):
        self.path.write_bytes(
            HEADER + assistant(('call_signal|fc_1', 'bash'), ('call_cancel|fc_2', 'read'))
            + result('51fce03e', 'call_signal|fc_1', 'exit by signal\nHTTP 401')
            + result('9f7d162e', 'call_cancel|fc_2', SAVED_INTERRUPTION, failed=True))
        rows, _ = self.read()
        self.assertEqual([row['span'].get('status') for row in rows], [{'code': 0}, {'code': 0}])
        for recorded in self.span.call_args_list:
            self.assertEqual(recorded.args[5]['outcome_reason'], 'interrupted')
            self.assertNotIn('output', recorded.args[5])
            self.assertEqual(recorded.args[6], '')
        self.assertEqual(self.span.call_args.args[3], 'tool Read')

    def test_review_2739_rejoined_session_keeps_one_stable_span_per_call(self):
        call = 'call_Qm3t|fc_0a1b'
        original = assistant((call, 'read')) + result('48e34f0e', call, 'working tree clean')
        self.path.write_bytes(HEADER + original)
        _, cursor = self.read()
        first_key = self.span.call_args.args[2]
        # Rejoining a Pi record appends the earlier turn again with new entry IDs, not new tool IDs.
        recovered = assistant((call, 'read'), entry_id='e99f795e-7c4c-44d5-9541-3814fe84868f')
        recovered += result('731176e9-862d-4949-aeed-b1a406925fc7', call, 'working tree clean')
        self.path = self.path.with_name('rejoined.jsonl')
        self.path.write_bytes(HEADER + original + recovered)
        self.span.reset_mock()
        rows, _ = self.read()
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.span.call_args.args[2], first_key)
        self.span.reset_mock()
        rows, _ = self.read(cursor)
        self.assertEqual(len(rows), 1)
        self.assertEqual(self.span.call_args.args[2], first_key)

    def test_review_2739_find_and_ls_keep_distinct_labels(self):
        self.path.write_bytes(HEADER + assistant(('call_find|fc_1', 'find'), ('call_ls|fc_2', 'ls'))
                              + result('29f16ea2', 'call_find|fc_1', 'file exists')
                              + result('7f1be2f9', 'call_ls|fc_2', 'one entry'))
        rows, _ = self.read()
        self.assertEqual(len(rows), 2)
        self.assertEqual([record.args[3] for record in self.span.call_args_list], ['tool Find', 'tool Ls'])

    def test_2722_ignore_other_provider_and_mark_an_abandoned_call_unknown(self):
        older = assistant(('call_elsewhere', 'read'), provider='anthropic') + result('6ac2ea0b', 'call_elsewhere', 'read')
        self.path.write_bytes(HEADER + older + assistant(('call_lost', 'bash')))
        rows, offset = self.read(now=AT / 1000 + 3601)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['span']['status'], {'code': 0})
        self.assertEqual(self.span.call_args.args[5]['outcome_reason'], 'no_result')
        self.assertEqual(offset, self.path.stat().st_size)


def recorded_span(service, trace, key, name, at, attrs, error, end):
    return {'service': service, 'span': {'spanId': sha256(key.encode()).hexdigest()[:16],
                                        'traceId': sha256(trace.encode()).hexdigest()[:32], 'trace': trace,
                                        'name': name, 'run': attrs['run']}}


class HostWiringTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.delivered = []

    def mac_export(self, db, root, send=None):
        def receive(rows):
            self.delivered.extend(row['span'] for row in rows)
            return b'{"partialSuccess":{"rejectedSpans":"0","errorMessage":"collector warning"}}'
        return export_mac(db, root, self.root / 'mac.json', span=recorded_span, error_type=lambda text: '',
                          send_rows=send if send is not None else receive)

    def linux_export(self, root, send=None):
        def receive(spans, key):
            self.assertEqual(key, 'disposable-key')
            self.delivered.extend(spans)
            return b'{}'
        return export_linux(root, self.root / 'linux.json', span=recorded_span, error_type=lambda text: '',
                            send_spans=send if send is not None else receive, key='disposable-key')

    def test_review_2739_both_jobs_discover_local_sessions_and_skip_recovered_calls(self):
        call = 'call_Qm3t|fc_0a1b'
        initial = HEADER + assistant((call, 'read')) + result('48e34f0e', call, 'working tree clean')
        restored = assistant((call, 'read'), entry_id='f2a6ca2f-534f-4e31-b55a-baf0f274c2c1') + result('71373400', call, 'working tree clean')
        mac, linux = self.root / 'crewmates', self.root / 'tasks'
        paths = [root / 'e6df149d' / 'sessions' / 'disposable.jsonl' for root in (mac, linux)]
        for path in paths:
            path.parent.mkdir(parents=True)
            path.write_bytes(initial)
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript('CREATE TABLE tasks (id TEXT, key TEXT); CREATE TABLE task_sessions (task_id TEXT, file TEXT, provider TEXT);')
        db.execute('INSERT INTO tasks VALUES (?, ?)', ('e6df149d', 'DAZL-123'))
        # The current provider is mutable; the saved assistant messages own the history.
        db.executemany('INSERT INTO task_sessions VALUES (?, ?, ?)', [('e6df149d', str(p), 'anthropic') for p in paths])
        self.assertEqual(self.mac_export(db, mac), (1, 0))
        self.assertEqual(self.linux_export(linux), (1, 0))
        first, second = self.delivered
        self.assertEqual((first['run'], second['run']), ('DAZL-123', 'e6df149d'))
        self.assertEqual((first['trace'], second['trace']), ('task e6df149d', 'task e6df149d'))
        self.assertEqual(first['spanId'], second['spanId'])
        for path in paths:
            path.write_bytes(initial + restored)
        self.assertEqual(self.mac_export(db, mac), (0, 0))
        self.assertEqual(self.linux_export(linux), (0, 0))
        self.assertEqual(len(self.delivered), 2)

    def session(self, root, count, task='e6df149d'):
        path = root / task / 'sessions' / 'disposable.jsonl'
        path.parent.mkdir(parents=True)
        ids = [f'call_{i}|fc_{i}' for i in range(count)]
        path.write_bytes(HEADER + assistant(*[(call, 'read') for call in ids])
                         + b''.join(result(f'{i:08x}', call, 'working tree clean') for i, call in enumerate(ids)))
        return path

    def test_review_2739_known_partial_receipt_stops_replay_only_for_its_file(self):
        linux = self.root / 'tasks'
        held = self.session(linux, 102)
        other = self.session(linux, 1, 'f85831ab')
        submissions = []

        def receive(rows):
            spans = [row['span'] for row in rows]
            submissions.append(spans)
            if len(spans) == 2:
                return b'{"partialSuccess":{"rejectedSpans":"1","errorMessage":"not returned to logs"}}'
            return b'{}'

        checkpoint = self.root / 'linux.json'
        sessions = [Session(held, 'e6df149d', 'e6df149d'), Session(other, 'f85831ab', 'f85831ab')]
        self.assertEqual(export_sessions(sessions, checkpoint, span=recorded_span, error_type=lambda _: '',
                                         send=receive), (101, 1))
        self.assertEqual([len(batch) for batch in submissions], [100, 2, 1])
        state = json.loads(checkpoint.read_text())
        self.assertEqual(state['offsets'][str(held)], 0)
        self.assertEqual(state['offsets'][str(other)], other.stat().st_size)
        later = 'f18593ac'
        self.session(linux, 1, later)
        self.assertEqual(self.linux_export(linux), (1, 1))
        self.assertEqual([span['run'] for span in self.delivered], [later])
        self.assertEqual(self.linux_export(linux), (0, 1))

    def test_review_2739_known_partial_receipt_holds_the_session_after_rename(self):
        root = self.root / 'tasks'
        path = self.session(root, 2)
        attempts = []

        def partial(spans, _key):
            attempts.append(len(spans))
            return b'{"partialSuccess":{"rejectedSpans":"1"}}'

        self.assertEqual(self.linux_export(root, send=partial), (0, 1))
        path.rename(path.with_name('rejoined.jsonl'))
        path.write_bytes(HEADER.replace(b'445a45fa', b'6dcd26bd')
                         + assistant(('call_new|fc_1', 'read'))
                         + result('29f16ea2', 'call_new|fc_1', 'file exists'))
        self.assertEqual(self.linux_export(root), (1, 1))
        self.assertEqual(attempts, [2])
        self.assertEqual(len(self.delivered), 1)

    def test_review_2739_one_missed_scan_does_not_forget_a_confirmed_file(self):
        linux = self.root / 'tasks'
        path = self.session(linux, 1)
        self.assertEqual(self.linux_export(linux), (1, 0))
        renamed = path.rename(path.with_suffix('.paused'))
        self.assertEqual(self.linux_export(linux), (0, 0))
        renamed.rename(path)
        self.assertEqual(self.linux_export(linux), (0, 0))
        self.assertEqual(len(self.delivered), 1)

    def test_review_2739_mac_unconfirmed_send_does_not_consume_the_file(self):
        root = self.root / 'crewmates'
        path = self.session(root, 1)
        attempts = []
        with sqlite3.connect(':memory:') as db:
            self.addCleanup(db.close)
            db.executescript('CREATE TABLE tasks (id TEXT, key TEXT); CREATE TABLE task_sessions (task_id TEXT, file TEXT);')
            db.execute('INSERT INTO task_sessions VALUES (?, ?)', ('e6df149d', str(path)))

            def uncertain(rows):
                attempts.extend(row['span'] for row in rows)
                if len(attempts) == 1:
                    raise TimeoutError('reply lost')
                if len(attempts) == 2:
                    return None
                return b'{"partialSuccess":{"rejectedSpans":true}}'

            for _ in range(3):
                self.assertEqual(self.mac_export(db, root, send=uncertain), (0, 1))
            self.assertEqual(self.mac_export(db, root), (1, 0))
            self.assertEqual(attempts, self.delivered * 3)


class MacRelayStagingTest(unittest.TestCase):
    def test_review_2739_rejects_relay_loop_drift_without_writing_a_stage(self):
        relay = dedent('''\
            import json
            import subprocess

            POST = """
            import json, sys, urllib.request
            by = json.load(sys.stdin)
            for service, spans in by.items():
                for i in range(0, len(spans), 100):
                    body = {'resourceSpans': [{'scopeSpans': [{'spans': spans[i:i+100]}]}]}
                    req = urllib.request.Request('http://127.0.0.1:4318/v1/traces', data=json.dumps(body).encode())
                    urllib.request.urlopen(req, timeout=30).read()
                print(service, len(spans))
            """

            def send(rows):
                subprocess.run(['relay', 'upload'], input=POST, text=True, check=True)
                subprocess.run(['relay', 'send'], input=json.dumps(rows), text=True, check=True)
        ''')
        variants = [
            ('batch index', 'for i in range', 'for start in range'),
            ('batch stride', 'len(spans), 100)', 'len(spans), 50)'),
            ('payload slice', 'spans[i:i+100]', 'spans[i:i+50]'),
            ('nested read', '        urllib.request.urlopen', '        if spans:\n            urllib.request.urlopen'),
            ('read signature', ').read()', ').read(1024)'),
            ('group binding', 'for service, spans in by.items():', 'for service, rows in by.items():'),
        ]
        with TemporaryDirectory() as folder:
            source, staged = (Path(folder) / name for name in ('relay.py', 'staged.py'))
            command = [sys.executable, '-B', str(Path(__file__).with_name('agent_steps_mac_receipt.py')), source]
            source.write_text(relay)
            accepted = subprocess.run([*command, staged], capture_output=True, text=True)
            self.assertEqual(accepted.returncode, 0, accepted.stderr)
            self.assertTrue(staged.is_file())
            for index, (case, before, after) in enumerate(variants):
                with self.subTest(case=case):
                    changed = relay.replace(before, after)
                    source.write_text(changed)
                    target = staged.with_stem(f'staged-{index}')
                    refused = subprocess.run([*command, target], capture_output=True, text=True)
                    self.assertEqual((refused.returncode, target.exists()), (1, False))
                    self.assertIn('Unrecognized OTLP relay body', refused.stderr)
                    self.assertEqual(source.read_text(), changed)
