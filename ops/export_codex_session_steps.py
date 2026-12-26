"""Host wiring for the existing macOS and Linux telemetry jobs; no transport of its own."""

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import NamedTuple

from codex_agent_steps import read_codex

BATCH_SIZE = 100


class DeliveryHeld(RuntimeError):
    """The known receiver state is insufficient to move the Codex checkpoint."""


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


@contextmanager
def _locked(checkpoint):
    with checkpoint.with_name(checkpoint.name + '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def _save(checkpoint, state):
    with NamedTemporaryFile(mode='w', dir=checkpoint.parent, delete=False) as pending:
        scratch = Path(pending.name)
        try:
            json.dump(state, pending)
            pending.flush()
            os.fsync(pending.fileno())
            pending.close()
            scratch.replace(checkpoint)
        finally:
            scratch.unlink(missing_ok=True)


def _rejected_spans(response, size):
    # The OTLP JSON response can report a partial rejection even after HTTP success.
    try:
        body = json.loads(response)
    except (TypeError, ValueError):
        raise DeliveryHeld('Codex transport returned no readable OTLP acknowledgment') from None
    if not isinstance(body, dict) or body.keys() - {'partialSuccess'}:
        raise DeliveryHeld('Codex transport returned an unrecognized OTLP acknowledgment')
    partial = body.get('partialSuccess', {})
    if not isinstance(partial, dict) or partial.keys() - {'rejectedSpans', 'errorMessage'}:
        raise DeliveryHeld('Codex transport returned an unrecognized partial acknowledgment')
    rejected = partial.get('rejectedSpans', 0)
    if isinstance(rejected, str) and rejected.isascii() and rejected.isdecimal() and len(rejected) <= len(str(size)):
        rejected = int(rejected)
    if type(rejected) is not int or not 0 <= rejected <= size:
        raise DeliveryHeld('Codex transport did not report a valid rejected-span count')
    return rejected


def receipt_for_relay(response, size):
    """Return only a rejected-span count across a helper's stdout boundary."""
    try:
        rejected = _rejected_spans(response, size)
    except DeliveryHeld:
        return b''
    return json.dumps({'partialSuccess': {'rejectedSpans': rejected}}).encode()


def _batches(rows):
    for i in range(0, len(rows), BATCH_SIZE):
        yield rows[i:i + BATCH_SIZE]


def _pair(row):
    return [row['span']['traceId'], row['span']['spanId']]


def _record_accepted(state, task, rows):
    seen = set(state['delivered'].get(task, []))
    state['delivered'][task] = sorted(seen | {row['span']['spanId'] for row in rows})


def _send_pending(checkpoint, state, send):
    pending = state['pending']
    if pending.get('held'):
        raise DeliveryHeld('Previous Codex acknowledgment needs reconciliation before sending again')
    rows = pending['rows']
    try:
        reply = send(rows)
    except Exception:
        # A lost reply can duplicate a delivery. Reuse the saved metadata and IDs, not a new identity.
        raise DeliveryHeld('Codex transport ended without confirming the batch; the same batch can retry') from None
    try:
        rejected = _rejected_spans(reply, len(rows))
    except DeliveryHeld:
        pending['held'] = True
        _save(checkpoint, state)
        raise
    if rejected:
        # OTLP partial success supplies a count, not the identity of the rejected spans.
        pending['held'] = True
        _save(checkpoint, state)
        raise DeliveryHeld(f'Codex receiver rejected {rejected} of {len(rows)} spans; acceptance needs reconciliation')
    _record_accepted(state, pending['task'], rows)
    del state['pending']
    _save(checkpoint, state)
    return len(rows)


def export_sessions(sessions, checkpoint, *, span, error_type, send):
    """Deliver at least once; `send` must return the OTLP JSON acknowledgment."""
    checkpoint = Path(checkpoint)
    with _locked(checkpoint):
        state = json.loads(checkpoint.read_text()) if checkpoint.exists() else {'offsets': {}, 'delivered': {}}
        resent = _send_pending(checkpoint, state, send) if 'pending' in state else 0
        return resent + _export(sessions, checkpoint, state, span, error_type, send)


def _export(sessions, checkpoint, state, span, error_type, send):
    offsets, delivered, sent = state['offsets'], state['delivered'], 0
    active_paths, active_tasks = set(), set()
    cursor_changed = False
    for path, task_id, run in sessions:
        key = str(path)
        active_paths.add(key)
        active_tasks.add(task_id)
        size = path.stat().st_size
        offset = offsets.get(key, 0)
        rows, next_offset = read_codex(path, offset if offset <= size else 0, task_id=task_id, run=run,
                                       span=span, error_type=error_type)
        seen = set(delivered.get(task_id, []))
        fresh = [row for row in rows if row['span']['spanId'] not in seen]
        for batch in _batches(fresh):
            # Keep the metadata batch so retries do not depend on the source session still being present.
            state['pending'] = {'task': task_id, 'rows': batch}
            _save(checkpoint, state)
            sent += _send_pending(checkpoint, state, send)
        cursor_changed |= offsets.get(key) != next_offset
        offsets[key] = next_offset
    active_state = {'offsets': {key: offsets[key] for key in active_paths},
                    'delivered': {task: ids for task, ids in delivered.items() if task in active_tasks}}
    if cursor_changed or active_state != state:
        _save(checkpoint, active_state)
    return sent


def reconcile_pending(checkpoint, confirmed_pairs):
    """After delivery settles, record exactly the pending pairs found durably in the receiver."""
    checkpoint = Path(checkpoint)
    with _locked(checkpoint):
        state = json.loads(checkpoint.read_text())
        pending = state.get('pending')
        confirmed = {tuple(pair) for pair in confirmed_pairs}
        if not pending or not pending.get('held') or confirmed - {tuple(_pair(row)) for row in pending['rows']}:
            raise DeliveryHeld('Reconciliation must describe the recorded held batch')
        accepted = [row for row in pending['rows'] if tuple(_pair(row)) in confirmed]
        _record_accepted(state, pending['task'], accepted)
        remaining = [row for row in pending['rows'] if tuple(_pair(row)) not in confirmed]
        if remaining:
            state['pending'] = {'task': pending['task'], 'rows': remaining}
        else:
            del state['pending']
        _save(checkpoint, state)


def _recent(sessions, since):
    return (session for session in sessions if since is None or session.path.stat().st_mtime >= since)


def export_mac(db, local_root, checkpoint, *, span, error_type, send_rows, since=None):
    return export_sessions(_recent(mac_sessions(db, local_root), since), checkpoint,
                           span=span, error_type=error_type, send=send_rows)


def export_linux(task_root, checkpoint, *, span, error_type, send_spans, key, since=None):
    return export_sessions(_recent(linux_sessions(task_root), since), checkpoint, span=span,
                           error_type=error_type, send=lambda rows: send_spans([row['span'] for row in rows], key))
