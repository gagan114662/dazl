# Session tool-step export

Refs #2722. The Codex reader uses the existing jobs' span factory and transport. It does not install or schedule another sender.

- **Linux:** Apply `agent_steps_linux.patch` to a disposable copy of the timer's `agent_steps.py` first (`git apply --unidiff-zero --check`). The patch adds an opt-in receipt for a single Codex batch; normal Claude sends are unchanged.
- **macOS:** Use `agent_steps_mac_receipt.py` to stage a copy of the task-event sender with opt-in count-only receipts. Insert `agent_steps_mac_post_send.py.inc` in its `main`, after the existing event checkpoint write and before its final summary. The Codex pass respects dry run and the existing cutoff. Legacy task-event sends use the unchanged relay body.

Each host keeps a separate Codex checkpoint. If a valid receipt reports rejected spans, the adapter holds the saved task and session ID without advancing its offset or replaying the partially accepted batch, even if the session file moves. A missing or unreadable receipt leaves the offset unchanged but allows the same IDs to retry. The adapter skips unreadable files and files without a saved session ID. Other sessions continue. A missed scan does not erase confirmed cursors or span IDs. Leave unattended rollout off until receiver behavior on a lost receipt is verified.

The adapter ships fixed labels and bounded status metadata, never tool arguments, output, or free-text errors. A background acknowledgment, a saved interruption, or a call without a recorded result is unknown. Join tool calls to task events by `trace_id`.

## Verify after install

Run a fresh Codex task on each host with a successful command and a command that exits nonzero. Confirm that each task's event and tool rows share a trace ID and that the success and failure statuses differ. Sample 20 Codex tool rows at random and report only the counts of checked rows and any keys, names or emails found.

## Verify receipts in a disposable copy only

Run `python3 -B -m unittest discover -s ops -p 'test_agent_steps.py'`. Never send deliberately repeated trace/span pairs to the live trace store. In a disposable receiver of the same version and configuration only, resend the identical pair in the same scope after losing the receipt. Inspect stored rows, not distinct query pairs: read-time deduplication can hide duplicate writes. A local sender replay does not establish physical receiver uniqueness.
