# Session tool-step export

Refs #2722. `export_codex_session_steps.py` connects the Pi JSONL reader to the existing agent telemetry exporters. It uses their span factory and transport; it does not install, schedule, or start a separate sender.

## Connect it to the existing jobs

- **macOS:** Call `export_mac(db, local_root, checkpoint, span=span, error_type=error_type, send_rows=send_rows, since=since)` after the task-event job saves its own watermark. Use its read-only database and existing retention cutoff. The session's saved messages, not the database's latest provider, identify its historical Codex calls. `send_rows` takes one batch of the existing row envelopes. In the existing relay, return `receipt_for_relay(response_body, span_count)` instead of discarding the OTLP response. Keep any helper output other than this count away from the receipt parser.
- **Linux:** Call `export_linux(task_root, checkpoint, span=span, error_type=error_type, send_spans=send_spans, key=key)` alongside the timer's Claude reader. The callback takes a list of bare spans and the key already held by the exporter. It must return the actual OTLP JSON body after the existing HTTP POST; keep the existing timeout and leave the Claude path unchanged. Do not rely on the current `send` callback until it returns that acknowledgment. The Codex reader resets a truncated cursor and does not add an age cutoff on this host.

Use a separate Codex checkpoint. A helper exit code, HTTP success alone, and a submitted row count do not acknowledge a batch. The adapter sends at most 100 spans at a time and persists the metadata batch before sending. It records full acknowledgments before advancing the file cursor. On a lost acknowledgment it retries the exact saved batch, even if the source moved or disappeared. This is at-least-once delivery: a successful retry may create a second stored row if the receiver does not deduplicate.

A partial or unreadable acknowledgment holds the pending batch rather than retrying it blindly. After delivery settles, query the same receiver and storage scope for the exact pending trace/span pairs. Pass the confirmed pairs to `reconcile_pending(checkpoint, confirmed_pairs)` only after verifying that read is complete and durable. The next run sends only the missing metadata rows. Do not substitute helper success or a summed count for the confirmed pairs.

Join tool calls to task events by `trace_id`. Count logical calls by distinct `(trace_id, span_id)` pairs until receiver deduplication is verified. Recovery may rewrite entry IDs but preserves the session ID and tool-call ID used to derive each span ID.

The adapter sends call metadata for counts, not tool arguments, output, output excerpts, or free-text errors. Fixed labels include `tool Bash`, `tool Read`, `tool Find`, and `tool Ls`. Bounded HTTP status codes remain separate from any human-readable tool result. A background acknowledgement, a saved interruption, or a call with no recorded result is unknown. No subscription or key is needed to replay disposable sessions.

## Verify after install

Run a fresh Codex task on each host with a harmless successful command and a command that exits nonzero. Record the host-to-task mapping in the private verification notes. Check that each task's event and tool rows have the same trace ID and that the successful and failed calls have different statuses. To check the shared receiver rather than either local checkpoint, retry an identical disposable trace/span pair through both paths with the same storage scope, confirm both acknowledgments, and query for exactly one visible span. Sample 20 Codex tool rows at random from the protected store; report only the checked row count and any key, name or email counts. Do not copy raw output to GitHub.

Run the disposable reader tests with `python3 -m unittest discover -s ops -p 'test_agent_steps.py'`.
