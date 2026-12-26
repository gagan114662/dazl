# Cold sequences

## Enable only after review

This change does not enable first-touch autopilot. It adds a separate server gate,
`SEQUENCES_ENABLED=1`, default off. `AUTOPILOT_KILL=1` also blocks sequence sends.
The existing authenticated `POST /api/internal/tick` drives the sequence scheduler.
Keep that scheduler running, ideally once per minute for own-inbox test mode.
A scheduled delay is a minimum, not a guarantee of delivery at the exact second.
No scheduler setup or flag was changed as part of the implementation.

## User flow

1. Draft an email from a verified lead with a published business address.
2. In Outreach, choose Create 3-step sequence.
3. Read/edit all three messages. The later messages use the tenant's key when
   available, otherwise fixed templates. Approval freezes the words. No model
   calls happen at send time.
4. Enable reply reading in Settings, accepting the new October 21 consent text.
   Existing read consent must be renewed. Gmail needs gmail.readonly scope. A
   mailbox connected with an app password needs its incoming server saved in
   Settings, and approval is refused unless dazl read that mailbox in the last
   two hours.
5. Approve all three steps together, then click Send now on the original email.
6. Steps 2/3 become due at 3/7 days from the first send. Any human reply, bounce,
   opt-out, manual stop, account pause, revoked read permission, or failed reply
   refresh blocks the later sends. Autoreplies do not count as human replies.
   From an app-password mailbox a delivery failure notice that names the first
   email or a follow-up also stops the set, but never suppresses the address,
   because the notice cannot prove who sent it. Follow-ups wait, and nothing
   sends, while the mailbox is disconnected, is not the one the first email left
   from, is not being read, failed its last read, was not read in the last two
   hours, or passed over a message it could not read. A passed-over message holds the
   sets that started before it (counting from when the first email could first
   have left, even if the person confirmed it late). The person opens their
   mailbox, stops the sequence of anyone who replied, opted out or whose email
   bounced, and presses Nothing else needs stopping on this page. That covers only the sets the page listed (newest
   first, 200 at most, ties by id; once a message was passed over in the app-password mailbox that sends, replied and stopped sets come after the rest) and the messages it showed. A message passed over after, a set
   outside the list or one that enters it later stays held until its own
   confirmation.

The original message and sequence share a single approval state. Editing any
message before sending clears every approval. Active sequences cannot be edited.
Stop them instead. The scheduler never layers warm-reply automation onto a lead
that has a cold sequence.

## Tomorrow's test

Only explicitly entered own-inbox addresses may use the test allowlist in
Outreach. These use +3 minutes / +7 minutes. A recipient not in that tenant's
current list always uses +3 days / +7 days. No client flag can change this.
Removing an address restores normal delays. Saving the list sends nothing.
This implementation was tested with synthetic fixtures and mocked Gmail only.
No real message was sent during development.

### Test-only route to the one approved consumer test inbox

Default is OFF: leave `OUTREACH_TEST_TENANT_ID` unset. To prepare the own-inbox
sequence test, the operator sets it to the isolated test account's exact tenant ID.
The exception requires ALL of: matching operator-selected tenant, exact recipient
`instinct114114@gmail.com`, and that address in that tenant's test inbox list.
Neither another address nor another tenant qualifies, even if they edit their list.
The list alone controls short sequence timing, never permission to bypass the gate.

The grant is rechecked at draft and send time, including after token refresh.
Removing the env or list entry blocks outstanding consumer-recipient drafts and
steps. Qualified drafts have `test = 1` and show "test mode" in Outreach and on
sequence cards. First-touch and sequence sends log test mode. Every other guard,
approval and shared daily cap still applies. Unset the env after the test.
Never select a production tenant as the test tenant. This does not enable real
prospect sends to consumer inboxes.

### One tracked check between two owned inboxes (#2122)

Use the release's `web/scripts/owned-inbox-check.mts` from the application host,
with the release's SQLite `DB_PATH` and mail encryption environment. Keep
`OUTREACH_TEST_TENANT_ID` set to the existing isolated personal test workspace.
Give the operator command `OUTREACH_TEST_SENDER` and `OUTREACH_TEST_RECIPIENT`
privately and only for that invocation. Do not put inbox addresses in Git,
command-line arguments, logs, or the web or scheduler environment. The recipient
must differ from the original pin and be on the workspace's Test inbox allowlist. The sender must be the
connected SMTP mailbox and have IMAP reading enabled on that same connection.

1. With approval for the test workspace write, run `node --experimental-strip-types scripts/owned-inbox-check.mts prepare --workspace ID` from `web/`.
   This creates one labeled draft and no sequence; repeating it returns the same
   draft for that recipient. It neither approves nor sends. The subject is
   `dazl mailbox check` and the body is `This message verifies delivery and reply
   reading between two owned test inboxes. It is not outreach.`
2. Verify the draft, both addresses, and sender identity privately. With separate
   authorization to send, run `node --experimental-strip-types scripts/owned-inbox-check.mts send --workspace ID --draft ID`.
   It accepts only the draft it prepared, uses the regular approval and SMTP send,
   and refuses to resend a sent or uncertain draft. If the result is uncertain,
   check the two test inboxes before doing anything else; do not retry.
3. Reply from the second inbox without asking to opt out. Verify the linked reply
   in dazl Inbox. Then use the delivered email's unsubscribe link and verify the
   new suppression. A real unsubscribe blocks that address across workspaces;
   leave it in effect.
4. The alternate recipient applies only during each command. On success or failure,
   nothing needs reloading or reverting in the application: the original send
   pin never changed there. If you changed the workspace's Test inbox allowlist
   for this check, restore the previous list and verify it after the check. Never
   delete the unsubscribe to reset the test.

## Send safety

A shared rolling budget reserves at most 20 emails per account in 24 hours across
first-touch, warm follow-ups and sequence steps. In-flight/uncertain attempts
reserve slots. Each sender claims synchronously and checks the budget after its
claim. Unknown outcomes never auto-retry. They pause the account. Resolve them
against Gmail Sent (or the Sent folder of the app-password mailbox the email left
from; an empty Sent folder alone does not show it was not delivered), then
explicitly resume. An interrupted claim older than 10 minutes becomes uncertain.

Steps use the original Gmail thread and Message-ID, or, for a first email sent
from an app-password mailbox, reply to the Message-ID dazl gave that email
(In-Reply-To and References). A set follows up only from the mailbox its first
email left from. Every send adds the standard
sender details and unsubscribe link. Suppression is checked again after token
refresh. Reply sync reads only threads the product started, not the whole inbox.
There is inevitably a narrow race between the final mailbox read and send; this
is polling, not an instantaneous reply webhook. Failed/partial sync fails closed.

## Analytics

Campaign = scan. Counts cover first messages, sequence steps and existing warm
follow-ups. Replies/bounces are distinct threads. The UI labels the derived
sent-minus-recorded-permanent-bounces number "No bounce reported". It is not
proof of delivery. Opens and bookings are not measured. No tracking pixel.

## Own-inbox sequence test fixture

The operator-designated test tenant (OUTREACH_TEST_TENANT_ID) can create a fixed
three-step verification set addressed only to its allowlisted own test inbox via
Staging only: POST /api/outreach/sequences/fixture with action=create_test_fixture (button on the
Sequences page, shown only when the gate passes). The three step texts are fixed
constants in lib/outreach/test-fixture.ts, approved word-for-word by the owner;
no LLM or template touches them. The fixture lead claims no verification
evidence (no excerpt, confidence or grade) and is labelled test-only; it is not
a real prospect. The fixture stays in draft until the owner reviews the exact
words in the UI and approves the set, then step 1 uses the normal manual send
path and steps 2/3 use test-mode timing (3/7 minutes) only while the recipient
remains the allowlisted test inbox. The route refuses any other tenant
(test_tenant_only) and refuses to run before the inbox is allowlisted
(test_inbox_not_allowlisted). Creating the fixture is idempotent.

## Verification

Run `npm test` and `npm run build` in web. Tests use injected Gmail/token responses,
never real mail. Browser previews use an isolated local database and synthetic
addresses ending in example.invalid. Production verification remains a separate,
explicitly approved own-inbox test after merge/deploy.
