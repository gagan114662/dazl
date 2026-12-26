# Session tool-step export

Refs #2722. `export_codex_session_steps.py` connects the Pi JSONL reader to the existing agent telemetry exporters. It uses their span factory, scrubber and transport; it does not install, schedule, or start a separate sender.

## Connect it to the existing jobs

- **macOS:** Call `mac_sessions(db, local_root)` with the task-event job's open read-only database and local session root. The existing LaunchAgent does not schedule the Claude session reader. Run the Codex pass after the job sends task events and saves their watermark, so a session failure cannot block those events.
- **Linux:** Call `linux_sessions(task_root)` in the existing session-step timer alongside the Claude reader. Keep the task-event sender separate.

1. Filter the session inventory with the job's existing retention policy. Call `export_sessions(sessions, checkpoint, span=span, clean=clean, error_type=error_type, send=send)` with the job's existing functions. The `send` callback receives the shared row envelope; unwrap each row's `span` if the existing transport takes OTLP spans directly.
2. Give Codex a job-local checkpoint separate from the task-event watermark and Claude cursor. The checkpoint advances only after the send succeeds. It remembers delivered span IDs for active tasks, so a rejoined session does not emit a second row for a call already delivered.
3. Join task events and tool rows by `trace_id`, not the displayed `run` label. Both pass `task <internal ID>` to the span factory. A Pi session and tool-call ID stay the same when recovery rewrites the entry ID, so the resulting span ID is stable across recovery and replay.

The adapter uses the Claude output and error limits. It only forwards bounded diagnostics, not command arguments or arbitrary result text. A background shell acknowledgement, interrupted result, or call with no recorded result is unknown, not a success or failure. The built-in shell and file-read tools keep the `tool Bash` and `tool Read` labels. No subscription or key is needed to replay disposable sessions.

## Verify after install

Run a fresh Codex task on each host with a harmless successful command and a command that exits nonzero. Record which task came from which host in the private verification notes. On the existing TrajectDB connection, check that each task's event and tool rows have the same trace ID, that the successful and failed calls have different statuses, and that replay does not add another row. Sample 20 Codex tool rows at random from the protected store; report only the checked row count and any key, name or email counts. Do not copy raw output to GitHub.

Run the disposable reader tests with `python3 -m unittest discover -s ops -p 'test_agent_steps.py'`.
