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
EXIT = re.compile(r'exit ([0-9]{1,3})$')
BACKGROUND = re.compile(r'Still running as background job [\w-]+; you will receive the result when it exits\.')
INTERRUPTED = re.compile(r'(?:Tool execution (?:was )?(?:aborted|interrupted|cancelled|canceled)|(?:The operation was|This operation was) aborted)[.!]?', re.IGNORECASE)
HTTP = re.compile(r'\bHTTP(?:Error| Error)?[ :]+([45][0-9]{2})\b', re.IGNORECASE)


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
    first_line = body.partition('\n')[0].strip()
    error_flag = message.get('isError')
    shell = call.tool == 'Bash'
    if shell and BACKGROUND.match(first_line):
        return 'background job accepted', '', '', True
    if (shell and first_line == 'exit by signal') or (error_flag is True and INTERRUPTED.fullmatch(first_line)):
        return 'tool call interrupted', '', '', True
    status = EXIT.fullmatch(first_line) if shell else None
    failed = error_flag is True or (status is not None and status[1] != '0')
    unknown = status is None and not failed and (shell or error_flag is not False)
    signals = [f'exit {status[1]}'] if status else []
    category = ''
    if failed:
        if http := HTTP.search(body):
            signals.append(f'HTTP {http[1]}')
        if error_type(body) == 'usage_limit':
            category = 'usage_limit'
            signals.append('usage limit reached')
    summary = '\n'.join(signals)
    output = '\n'.join((*signals, f'<output not copied, {len(body)} characters>'))
    return output, (summary or 'tool returned an error') if failed else '', category, unknown


def _entry(line):
    try:
        entry = json.loads(line)
    except ValueError:
        return {}
    return entry if isinstance(entry, dict) else {}


def read_codex(path, offset, *, task_id, run, span, clean, error_type, now=None):
    """Return spans and the next byte offset from a Pi session JSONL file.

    A caller must only persist the offset after sending the spans. A repeated
    read assigns the same span IDs, including if a session has moved folders.
    """
    now = time.time() if now is None else now
    path = Path(path)
    trace = f'task {task_id}'
    base = {'run': run, 'source': 'agent-session', 'gen_ai.provider.name': 'openai-codex'}
    rows, pending, pos = {}, {}, offset

    def add(call, output, error='', category='', unknown=False, *, end=None):
        if call.key in rows:
            return
        attrs = {**base, 'output': clean(output, OUTPUT_LIMIT), 'error': clean(error, ERROR_LIMIT), 'error_type': category}
        result = span(SERVICE, trace, call.key, f'tool {call.tool}', call.at, attrs, attrs['error'], end)
        if unknown:
            result['span']['status'] = {'code': 0}
        rows[call.key] = result

    with open(path, 'rb') as session:
        header = _entry(session.readline())
        recorded = header.get('id') if header.get('type') == 'session' else None
        session_id = recorded if isinstance(recorded, str) and recorded else path.name
        session.seek(offset)
        for line in session:
            if not line.endswith(b'\n'):
                break
            start, pos = pos, pos + len(line)
            entry = _entry(line)
            if entry.get('type') != 'message':
                continue
            message = entry.get('message')
            if not isinstance(message, dict):
                continue
            at = message.get('timestamp')
            if not isinstance(at, int) or isinstance(at, bool) or at <= 0:
                continue
            at /= 1000  # Pi message timestamps are milliseconds; the legacy span factory takes seconds.
            if message.get('role') == 'assistant' and message.get('provider') == 'openai-codex':
                parts = message.get('content')
                if not isinstance(parts, list):
                    continue
                for part in parts:
                    if not isinstance(part, dict) or part.get('type') != 'toolCall':
                        continue
                    call_id, name = part.get('id'), part.get('name')
                    if not isinstance(call_id, str) or not call_id or not isinstance(name, str):
                        continue
                    # A rejoined turn gets new entry IDs but preserves both the session and tool-call IDs.
                    key = json.dumps(['pi-step', task_id, session_id, call_id], separators=(',', ':'))
                    if key not in rows:
                        pending.setdefault(call_id, Call(start, key, TOOLS.get(name.lower(), 'other'), at))
            elif message.get('role') == 'toolResult':
                call_id = message.get('toolCallId')
                if isinstance(call_id, str) and (call := pending.pop(call_id, None)):
                    add(call, *_diagnostic(call, message, error_type), end=at)

    keep = []
    for call in pending.values():
        if now - call.at < 3600:
            keep.append(call.start)
        else:
            add(call, '<no result recorded>', unknown=True)
    return list(rows.values()), min(keep, default=pos)
