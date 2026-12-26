"""Issue #2722: replay the Pi SessionManager record, not a Codex CLI rollout."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

from codex_agent_steps import read_codex

AT = 1_798_310_000_000


def saved(entry_id, message):
    return json.dumps({'type': 'message', 'id': entry_id, 'message': message}).encode() + b'\n'


def assistant(*calls, provider='openai-codex'):
    return saved('4c285fa0', {'role': 'assistant', 'timestamp': AT, 'provider': provider, 'content': [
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
        self.clean = Mock(side_effect=lambda value, maximum: value[:maximum])

    def read(self, offset=0, now=AT / 1000 + 2):
        return read_codex(self.path, offset, task_id='e6df149d', run='DAZL-123', span=self.span, clean=self.clean,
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
                                   'output': 'exit 1\nHTTP 401\n<output not copied, 62 characters>',
                                   'error': 'exit 1\nHTTP 401', 'error_type': ''})
        self.assertEqual(bash[6:], ('exit 1\nHTTP 401', 1_798_310_001.5))
        self.assertEqual(read[3], 'tool Read')
        self.assertEqual(read[6], '')
        self.assertEqual(failure[6], 'tool returned an error')
        self.assertEqual(self.clean.call_args_list[2].args, (bash[5]['output'], 2000))
        self.assertEqual(self.clean.call_args_list[3].args, ('exit 1\nHTTP 401', 600))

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

    def test_2722_ignore_other_provider_and_mark_an_abandoned_call_unknown(self):
        older = assistant(('call_elsewhere', 'read'), provider='anthropic') + result('6ac2ea0b', 'call_elsewhere', 'read')
        self.path.write_bytes(older + assistant(('call_lost', 'bash')))
        rows, offset = self.read(now=AT / 1000 + 3601)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['span']['status'], {'code': 0})
        self.assertEqual(self.span.call_args.args[5]['output'], '<no result recorded>')
        self.assertEqual(offset, self.path.stat().st_size)
