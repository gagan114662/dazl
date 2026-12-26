"""Host wiring for the existing macOS and Linux telemetry jobs; no transport of its own."""

import json
from os import fstat
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import NamedTuple

from codex_agent_steps import read_codex, saved_session_id

BATCH_SIZE = 100


class Exported(NamedTuple):
    acknowledged: int
    files_failed: int


class Session(NamedTuple):
    path: Path
    task_id: str
    run: str


def mac_sessions(db, root):
    """Use the task-event job's open read-only database and configured local data root."""
    root = Path(root).resolve()
    # Release the database statement before the caller starts sending spans.
    files = db.execute('''
        SELECT s.file, s.task_id, t.key FROM task_sessions s LEFT JOIN tasks t ON t.id = s.task_id
    ''').fetchall()
    for file, task, key in files:
        if file:
            path = Path(file).resolve()
            if path.is_relative_to(root) and path.is_file():
                yield Session(path, task, key or task)


def linux_sessions(root):
    """Use the session-step timer's configured task root, not the task-event sender."""
    root = Path(root).resolve()
    for path in root.glob('*/sessions/**/*.jsonl'):
        if path.is_file() and path.resolve().is_relative_to(root):
            task = path.relative_to(root).parts[0]
            yield Session(path, task, task)


def _rejected(response, size):
    try:
        body = json.loads(response)
    except (TypeError, ValueError):
        return None
    if not isinstance(body, dict) or body.keys() - {'partialSuccess'}:
        return None
    partial = body.get('partialSuccess', {})
    if not isinstance(partial, dict) or partial.keys() - {'rejectedSpans', 'errorMessage'}:
        return None
    rejected = partial.get('rejectedSpans', 0)
    if isinstance(rejected, str) and len(rejected) <= len(str(size)) and rejected.isascii() and rejected.isdecimal():
        rejected = int(rejected)
    return rejected if type(rejected) is int and 0 <= rejected <= size else None


def export_sessions(sessions, checkpoint, *, span, error_type, send):
    checkpoint = Path(checkpoint)
    prior = json.loads(checkpoint.read_text()) if checkpoint.exists() else {'offsets': {}, 'delivered': {}}
    offsets = dict(prior['offsets'])
    delivered = {task: set(ids) for task, ids in prior['delivered'].items()}
    rejected_sessions = {tuple(identity) for identity in prior.get('rejected_sessions', [])}
    acknowledged, failed = 0, 0
    for path, task_id, run in sessions:
        key = str(path)
        offset = offsets.get(key, 0)
        try:
            with path.open('rb') as session:
                session_id = saved_session_id(session)
                identity = (task_id, session_id)
                if session_id is None or identity in rejected_sessions:
                    failed += 1
                    continue
                if offset > fstat(session.fileno()).st_size:
                    offset = 0
                rows, following = read_codex(session, offset, session_id=session_id,
                                             task_id=task_id, run=run, span=span, error_type=error_type)
        except OSError:
            failed += 1
            continue
        seen = delivered.setdefault(task_id, set())
        fresh = [row for row in rows if row['span']['spanId'] not in seen]
        for start in range(0, len(fresh), BATCH_SIZE):
            batch = fresh[start:start + BATCH_SIZE]
            try:
                rejected = _rejected(send(batch), len(batch))
            except Exception:
                rejected = None
            if rejected != 0:
                # OTLP forbids resending a partial success; the receipt does not identify rejected spans.
                if rejected is not None:
                    rejected_sessions.add(identity)
                failed += 1
                offsets[key] = offset
                break
            seen.update(row['span']['spanId'] for row in batch)
            acknowledged += len(batch)
        else:
            offsets[key] = following
    state = {'offsets': offsets, 'delivered': {task: sorted(ids) for task, ids in delivered.items()}}
    if rejected_sessions:
        state['rejected_sessions'] = [list(identity) for identity in sorted(rejected_sessions)]
    if state != prior:
        with NamedTemporaryFile(mode='w', dir=checkpoint.parent, delete=False) as pending:
            scratch = Path(pending.name)
            try:
                json.dump(state, pending)
                pending.close()
                scratch.replace(checkpoint)
            finally:
                scratch.unlink(missing_ok=True)
    return Exported(acknowledged, failed)


def _recent(sessions, since):
    return (session for session in sessions if since is None or session.path.stat().st_mtime >= since)


def export_mac(db, local_root, checkpoint, *, span, error_type, send_rows, since=None):
    return export_sessions(_recent(mac_sessions(db, local_root), since), checkpoint,
                           span=span, error_type=error_type, send=send_rows)


def export_linux(task_root, checkpoint, *, span, error_type, send_spans, key, since=None):
    return export_sessions(_recent(linux_sessions(task_root), since), checkpoint, span=span,
                           error_type=error_type, send=lambda rows: send_spans([row['span'] for row in rows], key))
