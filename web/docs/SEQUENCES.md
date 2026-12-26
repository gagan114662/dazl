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

### Test-only route to the one approved test inbox

Default is OFF: leave `OUTREACH_TEST_TENANT_ID` unset. To prepare the own-inbox
sequence test, the operator sets it to the isolated test account's exact tenant ID.
The operator also sets `OUTREACH_TEST_INBOX` to the one approved email address
in the service environment. The exception requires the selected tenant, an
exact match with that setting, and the same address in the tenant's test inbox list.
A missing or malformed setting blocks every recipient in the designated workspace.
Neither another address nor another tenant qualifies, even if they edit their list.
The list alone controls short sequence timing, never permission to bypass the gate.
The #988 staging fixture also requires that the unique user matching
`OUTREACH_TEST_INBOX` belong to `OUTREACH_TEST_TENANT_ID`. Changing only the
address cannot select another workspace, and the plan does not print the inbox.
If the approved inbox changes, first-touch and verification fixture creation
refuses to reuse a saved fixture for the old inbox. Nothing is removed or changed.
The existing Remove controls still apply their own checks before deleting a fixture.

The grant is rechecked at draft and send time, including after token refresh.
Removing or changing the designated workspace or inbox, or removing the allowlist
entry, holds stored test mail even at a work-domain address. Qualified drafts have
`test = 1` and show "test mode" in Outreach and on sequence cards. First-touch
and sequence sends log test mode. Every other guard, approval and shared daily
cap still applies. Unset the test settings after the test.
Never select a production tenant as the test tenant. This does not enable real
prospect sends to consumer inboxes.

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
