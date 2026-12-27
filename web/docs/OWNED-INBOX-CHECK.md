# Tracked check between two owned inboxes (#2122)

The host command uses the release's SQLite `DB_PATH` and mail encryption
settings. Run it from `web/` with `OUTREACH_TEST_TENANT_ID` set to the existing
isolated personal test workspace. The active SMTP mailbox must be the first
owned inbox and must be reading replies over IMAP on the same connection.

For **each invocation only**, supply the first inbox as `OUTREACH_TEST_SENDER`
and the second inbox as `OUTREACH_TEST_INBOX` in the command's private
process environment. Confirm the second inbox differs from the application's
usual configured inbox. Do not change the web or scheduler environment or put
either inbox on the command line, in logs, or in Git.

1. Get approval for the test workspace writes, including temporarily replacing
   and then restoring its **Test inbox allowlist**. Verify no other send is in
   flight for that workspace. Save the current allowlist privately, then
   replace it with **only** the second inbox. Confirm the web app and scheduler
   have no eligible recipient in that workspace: their usual pin is absent
   from the allowlist, and the second inbox is not their pin. Once ordinary
   sends are blocked, check again for sends in flight. Stop the check and
   restore the previous allowlist if any send is still in flight or either
   inbox remains eligible outside the command.
2. Run
   `node --experimental-strip-types scripts/owned-inbox-check.mts prepare --workspace ID`.
   This creates one labeled draft and no sequence. Running it again returns the
   same draft for that recipient; neither run approves or sends. The subject is
   `dazl mailbox check` and the body is `This message verifies delivery and reply
   reading between two owned test inboxes. It is not outreach.`
3. Verify the draft and both inboxes privately. With separate authorization to
   send, run `node --experimental-strip-types scripts/owned-inbox-check.mts send --workspace ID --draft ID`.
   The command accepts only its own labeled draft. Before opening SMTP it
   rechecks the sole allowlist entry and that the same mailbox reads replies.
   It refuses to resend a sent or uncertain draft. If delivery is uncertain,
   check the two inboxes before trying another send; do not retry this one.
4. Reply from the second inbox without asking to opt out. Verify the linked
   reply in dazl Inbox. Then use the delivered email's unsubscribe link and
   verify suppression across workspaces. Leave the genuine unsubscribe in effect.
5. On success or failure, restore the previous allowlist and verify the second
   inbox is ineligible in the application. The command's recipient setting ends
   with its process. Do not remove the unsubscribe or change any other draft
   as cleanup.
