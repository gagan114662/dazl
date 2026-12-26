"""Read Codex tool steps for the existing Infinitary session-step exporter.

The caller owns session discovery, its task identity, the cursor and delivery.
Use the same span factory and scrubber as the caller's Claude session reader.
"""

import json
import re
import time
from pathlib import Path
from typing import NamedTuple

SERVICE = 'infinitary-agents'
OUTPUT_LIMIT = 2000
ERROR_LIMIT = 600
# Custom integration labels may contain account names. Only publish built-in labels.
TOOLS = {name.lower(): name for name in ('Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent')}
EXIT = re.compile(r'exit (\d{1,3}|by signal)(?:\n|$)')
HTTP = re.compile(r'\bHTTP(?:Error| Error)?[ :]+([45]\d\d)\b', re.IGNORECASE)


class Call(NamedTuple):
    start: int
    key: str
    tool: str
    at: float


def _diagnostic(call, message, error_type):
    # Shell, file and browser results can contain arbitrary names and page text.
    # Copy only protocol-level diagnostics; a text scrubber cannot recognize every name.
    content = message.get('content')
    body = '\n'.join(part['text'] for part in content if isinstance(part, dict)
                     and part.get('type') == 'text' and isinstance(part.get('text'), str)) if isinstance(content, list) else ''
    failed = message.get('isError') is True
    signals = []
    exit_status = EXIT.match(body) if call.tool == 'Bash' else None
    if exit_status:
        code = exit_status[1]
        failed |= code != '0'
        signals.append(f'exit {code}')
    category = ''
    if failed:
        if http := HTTP.search(body):
            signals.append(f'HTTP {http[1]}')
        if error_type(body) == 'usage_limit':
            category = 'usage_limit'
            signals.append('usage limit reached')
    summary = '\n'.join(signals)
    output = '\n'.join((*signals, f'<output not copied, {len(body)} characters>'))
    return output, (summary or 'tool returned an error') if failed else '', category


def read_codex(path, offset, *, task_id, run, span, clean, error_type, now=None):
    """Return spans and the next byte offset from a Pi session JSONL file.

    A caller must only persist the offset after sending the spans. A repeated
    read assigns the same span IDs, including if a session has moved folders.
    """
    now = time.time() if now is None else now
    path = Path(path)
    trace = f'task {task_id}'
    base = {'run': run, 'source': 'agent-session', 'gen_ai.provider.name': 'openai-codex'}
    rows, pending, pos = [], {}, offset

    def row(call, output, error='', category='', end=None):
        attrs = {**base, 'output': clean(output, OUTPUT_LIMIT), 'error': clean(error, ERROR_LIMIT), 'error_type': category}
        result = span(SERVICE, trace, call.key, f'tool {call.tool}', call.at, attrs, attrs['error'], end)
        if end is None:
            result['span']['status'] = {'code': 0}
        return result

    with open(path, 'rb') as session:
        session.seek(offset)
        for line in session:
            if not line.endswith(b'\n'):
                break
            start, pos = pos, pos + len(line)
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or entry.get('type') != 'message':
                continue
            message = entry.get('message')
            if not isinstance(message, dict):
                continue
            at = message.get('timestamp')
            if not isinstance(at, int) or isinstance(at, bool) or at <= 0:
                continue
            at /= 1000  # Pi message timestamps are milliseconds; the legacy span factory takes seconds.
            if message.get('role') == 'assistant' and message.get('provider') == 'openai-codex':
                parts, entry_id = message.get('content'), entry.get('id')
                if not isinstance(parts, list) or not isinstance(entry_id, str) or not entry_id:
                    continue
                for index, part in enumerate(parts):
                    if not isinstance(part, dict) or part.get('type') != 'toolCall':
                        continue
                    call_id, name = part.get('id'), part.get('name')
                    if not isinstance(call_id, str) or not call_id or not isinstance(name, str):
                        continue
                    key = f'pi-step:{task_id}:{path.name}:{entry_id}:{index}'
                    pending[call_id] = Call(start, key, TOOLS.get(name.lower(), 'other'), at)
            elif message.get('role') == 'toolResult':
                call_id = message.get('toolCallId')
                if isinstance(call_id, str) and (call := pending.pop(call_id, None)):
                    rows.append(row(call, *_diagnostic(call, message, error_type), end=at))

    keep = []
    for call in pending.values():
        if now - call.at < 3600:
            keep.append(call.start)
        else:
            rows.append(row(call, '<no result recorded>'))
    return rows, min(keep, default=pos)
