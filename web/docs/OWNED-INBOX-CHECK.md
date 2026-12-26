# Tracked check between two owned inboxes (#2122)

The host command uses the release's SQLite `DB_PATH` and mail encryption
settings. Run it from `web/` with `OUTREACH_TEST_TENANT_ID` set to the existing
isolated personal test workspace. The active SMTP mailbox must be the first
owned inbox and must be reading replies over IMAP on the same connection.

For **each invocation only**, supply the first inbox as `OUTREACH_TEST_SENDER`
and replace `OUTREACH_TEST_INBOX` with the second inbox in the command's
private environment. Confirm the second inbox differs from the application's
usual configured inbox and is on the workspace's Test inbox allowlist. Do not
change the web or scheduler environment or put either inbox on the command
line, in logs, or in Git. These commands do not update the allowlist.

1. With approval for the test workspace write, run
   `node --experimental-strip-types scripts/owned-inbox-check.mts prepare --workspace ID`.
   This creates one labeled draft and no sequence. Running it again returns the
   same draft for that recipient; neither run approves or sends. The subject is
   `dazl mailbox check` and the body is `This message verifies delivery and reply
   reading between two owned test inboxes. It is not outreach.`
2. Verify the draft and both inboxes privately. With separate authorization to
   send, run `node --experimental-strip-types scripts/owned-inbox-check.mts send --workspace ID --draft ID`.
   The command accepts only its own labeled draft and uses regular approval and
   SMTP tracking. It refuses to resend a sent or uncertain draft. If delivery
   is uncertain, check the two inboxes before doing anything else; do not retry.
3. Reply from the second inbox without asking to opt out. Verify the linked
   reply in dazl Inbox. Then use the delivered email's unsubscribe link and
   verify suppression across workspaces. Leave the genuine unsubscribe in effect.
4. On success or failure, the command's recipient setting ends with the
   process. Restore the previous allowlist if it changed for this check, and
   verify the second inbox is ineligible in the application. Do not remove the
   unsubscribe or change any other draft as cleanup.
