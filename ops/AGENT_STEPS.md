# Session tool-step export

Refs #2722. `codex_agent_steps.read_codex` is the Codex reader for the existing session-step job. It reads Pi JSONL, not Codex CLI rollouts, and returns the same row envelope and next byte offset as the Claude reader. It does not open a database, send spans, or run another job.

## Connect it to an existing job

Use this adapter in the session-step exporter on macOS and Linux. Keep the existing Claude reader, task-event sender, credentials and TrajectDB transport in place.

1. Pass the session file path, the task's internal ID, and the task key the task-event sender uses as `run` (or its internal ID when there is no key). Derive identity from the job's session-to-task mapping, never from message content. Both readers pass `task <internal ID>` to the same span factory.
2. Call `read_codex(path, offset, task_id=task_id, run=run, span=span, clean=clean, error_type=error_type)` with the job's existing span factory, scrubber and error classifier. Keep a separate cursor for Codex: the Claude reader can have advanced its cursor past Pi records it did not recognize. Discover Codex sessions using the same scope and retention window as Claude sessions. Pass the returned rows through the existing deduplication and transport, then save the returned cursor after a successful send.
3. Keep the same session filename when resuming or moving a session. The span ID derives from the task, session filename and call entry so replaying a chunk does not increase the count. The adapter marks calls with no recorded result as unknown after the same one-hour wait as the Claude reader.

The adapter uses the Claude output and error limits. It only forwards bounded diagnostics (such as the shell exit code), not command arguments or arbitrary result text. File and browser results can contain page text or names the shared scrubber does not know; the trace stores their text length instead. No subscription or key is needed to replay disposable sessions.

## Verify after install

Run a fresh Codex task on each host with a harmless successful command and a command that exits nonzero. Record which task came from which host in the private verification notes. On the existing TrajectDB connection, check that each task's event and tool rows have the same trace ID, that the successful and failed calls have different statuses, and that replay does not add another row. Sample 20 Codex tool rows at random from the protected store; report only the checked row count and any key, name or email counts. Do not copy raw output to GitHub.

Run the disposable reader tests with `python3 -m unittest discover -s ops -p 'test_agent_steps.py'`.
