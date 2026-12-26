"""Host wiring for the existing macOS and Linux telemetry jobs; no transport of its own."""

import json
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import NamedTuple

from codex_agent_steps import read_codex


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
        WHERE s.provider = 'openai-codex'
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


def export_sessions(sessions, checkpoint, *, span, clean, error_type, send):
    """Deliver through the caller's existing transport; keep a separate Codex checkpoint.

    Callers supply only sessions within their configured retention window. They
    keep the task-event watermark and the Claude session cursor separately.
    """
    checkpoint = Path(checkpoint)
    if checkpoint.exists():
        prior = json.loads(checkpoint.read_text())
    else:
        prior = {'offsets': {}, 'delivered': {}}
    offsets, delivered, sent = {}, {}, 0
    for path, task_id, run in sessions:
        key = str(path)
        size = path.stat().st_size
        offset = prior['offsets'].get(key, 0)
        rows, offsets[key] = read_codex(path, offset if offset <= size else 0, task_id=task_id, run=run,
                                        span=span, clean=clean, error_type=error_type)
        seen = delivered.setdefault(task_id, set(prior['delivered'].get(task_id, [])))
        fresh = []
        for row in rows:
            span_id = row['span']['spanId']
            if span_id not in seen:
                fresh.append(row)
                seen.add(span_id)
        if fresh:
            send(fresh)
            sent += len(fresh)
    state = {'offsets': offsets, 'delivered': {task: sorted(ids) for task, ids in delivered.items()}}
    if state != prior:
        # If delivery or replacement fails, the old cursor can be replayed with the same span IDs.
        with NamedTemporaryFile(mode='w', dir=checkpoint.parent, delete=False) as pending:
            scratch = Path(pending.name)
            try:
                json.dump(state, pending)
                pending.close()
                scratch.replace(checkpoint)
            finally:
                scratch.unlink(missing_ok=True)
    return sent
