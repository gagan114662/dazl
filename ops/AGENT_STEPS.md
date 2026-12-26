# Session tool-step export

Refs #2722. The Codex reader uses the existing jobs' span factory and transport. It does not install or schedule another sender.

- **Linux:** Apply `agent_steps_linux.patch` to a disposable copy of the timer's `agent_steps.py` first (`git apply --unidiff-zero --check`). The patch adds an opt-in receipt for a single Codex batch; normal Claude sends are unchanged.
- **macOS:** Use `agent_steps_mac_receipt.py` to stage a copy of the task-event sender with opt-in count-only receipts. Insert `agent_steps_mac_post_send.py.inc` in its `main`, after the existing event checkpoint write and before its final summary. The Codex pass respects dry run and the existing cutoff. Legacy task-event sends use the unchanged relay body.

Each host keeps a separate Codex checkpoint. If a valid receipt reports rejected spans, the adapter holds that file without advancing its offset or replaying the partially accepted batch. A missing or unreadable receipt leaves the offset unchanged but allows the same IDs to retry. Other files continue. A missed scan does not erase confirmed cursors or span IDs. Leave unattended rollout off until receiver behavior on a lost receipt is verified. Counting distinct `(trace_id, span_id)` pairs does not establish that the receiver stored just one row.

The adapter ships fixed labels and bounded status metadata, never tool arguments, output, or free-text errors. A background acknowledgment, a saved interruption, or a call without a recorded result is unknown. Join tool calls to task events by `trace_id`.

## Verify after install

Run a fresh Codex task on each host with a successful command and a command that exits nonzero. Confirm that each task's event and tool rows share a trace ID and that the success and failure statuses differ. Retrying an identical trace/span pair in the same receiver scope checks for duplicate stored rows; a local replay or helper exit does not. Sample 20 Codex tool rows at random and report only the counts of checked rows and any keys, names or emails found.

Run the disposable reader tests with `python3 -B -m unittest discover -s ops -p 'test_agent_steps.py'`.
