"""Issue #2722: replay the Pi SessionManager record, not a Codex CLI rollout."""

from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from codex_agent_steps import read_codex
from export_codex_session_steps import DeliveryHeld, export_linux, export_mac, receipt_for_relay, reconcile_pending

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
        return read_codex(self.path, offset, task_id='e6df149d', run='DAZL-123', span=self.span,
                          error_type=lambda text: '', now=now)

    def test_2722_completed_calls_use_task_trace_and_protocol_status_without_raw_text(self):
        self.path.write_bytes(
            assistant(('call_Qm3t|fc_0a1b', 'bash'), ('call_2|fc_2', 'read'), ('call_3|fc_3', 'read'))
            + result('9d49e0ab', 'call_2|fc_2', 'working tree clean')
            + result('8cb0ca62', 'call_Qm3t|fc_0a1b', 'exit 1\ngh: HTTP 401: Bad credentials (private@example.invalid)')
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
        initial = prompt + assistant(('call_done', 'read'), ('call_waiting', 'bash')) + result('66bf0d88', 'call_done', 'read')
        self.path.write_bytes(initial + second[:-1])
        rows, offset = self.read()
        self.assertEqual((len(rows), offset), (1, len(prompt)))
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
        self.path.write_bytes(assistant(('call_bg|fc_1', 'bash')) + result('3cf37b43', 'call_bg|fc_1', receipt))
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
            assistant(('call_signal|fc_1', 'bash'), ('call_cancel|fc_2', 'read'))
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
        self.path.write_bytes(older + assistant(('call_lost', 'bash')))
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
            return receipt_for_relay(b'{"partialSuccess":{"rejectedSpans":"0","errorMessage":"collector warning"}}', len(rows))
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
        self.assertEqual(self.mac_export(db, mac), 1)
        self.assertEqual(self.linux_export(linux), 1)
        first, second = self.delivered
        self.assertEqual((first['run'], second['run']), ('DAZL-123', 'e6df149d'))
        self.assertEqual((first['trace'], second['trace']), ('task e6df149d', 'task e6df149d'))
        self.assertEqual(first['spanId'], second['spanId'])
        for path in paths:
            path.write_bytes(initial + restored)
        self.assertEqual(self.mac_export(db, mac), 0)
        self.assertEqual(self.linux_export(linux), 0)
        self.assertEqual(len(self.delivered), 2)

    def session(self, root, count):
        path = root / 'e6df149d' / 'sessions' / 'disposable.jsonl'
        path.parent.mkdir(parents=True)
        ids = [f'call_{i}|fc_{i}' for i in range(count)]
        path.write_bytes(HEADER + assistant(*[(call, 'read') for call in ids])
                         + b''.join(result(f'{i:08x}', call, 'working tree clean') for i, call in enumerate(ids)))
        return path

    def test_review_2739_lost_acknowledgment_retries_exact_saved_metadata_even_without_the_source(self):
        linux = self.root / 'tasks'
        path = self.session(linux, 1)
        attempts = []

        def fail(spans, _key):
            attempts.extend(spans)
            raise ConnectionError('send did not return')

        with self.assertRaisesRegex(DeliveryHeld, 'without confirming'):
            self.linux_export(linux, send=fail)
        checkpoint = self.root / 'linux.json'
        state = json.loads(checkpoint.read_text())
        self.assertNotIn(str(path), state['offsets'])
        self.assertIn('pending', state)
        self.assertEqual(state['pending']['rows'][0]['span'], attempts[0])
        path.unlink()
        self.assertEqual(self.linux_export(linux), 1)
        self.assertEqual(self.delivered, attempts)
        self.assertNotIn('pending', json.loads(checkpoint.read_text()))
        self.assertEqual(self.linux_export(linux), 0)

    def test_review_2739_mac_relay_returns_a_count_not_the_receivers_error_text(self):
        reply = b'{"partialSuccess":{"rejectedSpans":"1","errorMessage":"Invalid field from private@example.invalid"}}'
        self.assertEqual(json.loads(receipt_for_relay(reply, 2)), {'partialSuccess': {'rejectedSpans': 1}})
        self.assertEqual(receipt_for_relay(b'{"notAnOtlpReceipt":true}', 2), b'')

    def test_review_2739_mac_helper_exit_does_not_acknowledge_otlp(self):
        root = self.root / 'crewmates'
        path = self.session(root, 1)
        with sqlite3.connect(':memory:') as db:
            self.addCleanup(db.close)
            db.executescript('CREATE TABLE tasks (id TEXT, key TEXT); CREATE TABLE task_sessions (task_id TEXT, file TEXT);')
            db.execute('INSERT INTO task_sessions VALUES (?, ?)', ('e6df149d', str(path)))
            with self.assertRaisesRegex(DeliveryHeld, 'no readable OTLP acknowledgment'):
                self.mac_export(db, root, send=lambda rows: None)
            with self.assertRaisesRegex(DeliveryHeld, 'needs reconciliation'):
                self.mac_export(db, root)
        self.assertEqual(self.delivered, [])

    def test_review_2739_partial_ack_preserves_accepted_batches_and_retries_only_verified_missing(self):
        linux = self.root / 'tasks'
        path = self.session(linux, 102)
        submissions = []
        receipts = [b'{}', b'{"partialSuccess":{"rejectedSpans":"1","errorMessage":"not returned to logs"}}']

        def send(spans, _key):
            submissions.append(spans)
            return receipts.pop(0)

        with self.assertRaisesRegex(DeliveryHeld, 'rejected 1 of 2 spans'):
            self.linux_export(linux, send=send)
        self.assertEqual(list(map(len, submissions)), [100, 2])
        checkpoint = self.root / 'linux.json'
        state = json.loads(checkpoint.read_text())
        self.assertNotIn(str(path), state['offsets'])
        self.assertEqual(len(state['delivered']['e6df149d']), 100)
        self.assertEqual(len(state['pending']['rows']), 2)
        with self.assertRaisesRegex(DeliveryHeld, 'needs reconciliation'):
            self.linux_export(linux, send=send)
        self.assertEqual(len(submissions), 2)
        accepted, missing = submissions[1]
        reconcile_pending(checkpoint, [[accepted['traceId'], accepted['spanId']]])
        self.assertEqual(self.linux_export(linux), 1)
        self.assertEqual(self.delivered, [missing])
        self.assertEqual(self.linux_export(linux), 0)
