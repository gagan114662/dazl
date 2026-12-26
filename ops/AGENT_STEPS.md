# Session tool-step export

Refs #2722. `export_codex_session_steps.py` connects the Pi JSONL reader to the existing agent telemetry exporters. It uses their span factory and transport; it does not install, schedule, or start a separate sender.

## Connect it to the existing jobs

- **macOS:** Call `mac_sessions(db, local_root)` with the task-event job's open read-only database and local session root. Run the pass after the job sends task events and saves their watermark. The latest provider in the database is mutable; the saved assistant messages identify which calls came from Codex.
- **Linux:** Call `linux_sessions(task_root)` in the existing session-step timer alongside the Claude reader. Keep the task-event sender separate.

1. Filter the session inventory with the job's existing retention policy. Call `export_sessions(sessions, checkpoint, span=span, error_type=error_type, send=send)` with the job's existing functions. The `send` callback receives the shared row envelope; unwrap each row's `span` if the existing transport takes OTLP spans directly.
2. Give Codex a job-local checkpoint separate from the task-event watermark and Claude cursor. The checkpoint advances only after the send succeeds. It remembers delivered span IDs for active tasks, so a rejoined session does not emit a second row for a call already delivered.
3. Join task events and tool rows by `trace_id`, not the displayed `run` label. Both pass `task <internal ID>` to the span factory. A Pi session and tool-call ID stay the same when recovery rewrites the entry ID, so the resulting span ID is stable across recovery and replay.

The adapter sends call metadata for counts, not tool arguments, output, output excerpts, or free-text errors. Fixed labels include `tool Bash`, `tool Read`, `tool Find`, and `tool Ls`. Bounded HTTP status codes remain separate from any human-readable tool result. A background acknowledgement, a saved interruption, or a call with no recorded result is unknown. No subscription or key is needed to replay disposable sessions.

## Verify after install

Run a fresh Codex task on each host with a harmless successful command and a command that exits nonzero. Record the host-to-task mapping in the private verification notes. Check that each task's event and tool rows have the same trace ID and that the successful and failed calls have different statuses. To check the shared receiver rather than either local checkpoint, retry an identical disposable trace/span pair through both paths with the same storage scope, confirm both acknowledgments, and query for exactly one visible span. Sample 20 Codex tool rows at random from the protected store; report only the checked row count and any key, name or email counts. Do not copy raw output to GitHub.

Run the disposable reader tests with `python3 -m unittest discover -s ops -p 'test_agent_steps.py'`.
