// One answer to "is the mailbox that sent this email being read?" (Refs #2122), used by the send gate (store.ts
// replySafetyStale) and by the reply counts (reply-reading.ts repliesObserved). A reply or a stop request goes to the
// address an email was sent from (outreach_messages.sent_from), so reading some other mailbox says nothing about it.
//   - Gmail reading covers what was sent through that Google account. A Gmail send from before the address was recorded
//     counts as that account's: its reply check fails as a whole when a thread is not in the mailbox.
//   - Reading over IMAP covers everything sent from that address, through Google or with the app password.
//   - An email the person sent by hand has no mailbox dazl knows. The callers decide about those.
// read: the addresses being read, lower case, or null. Returns a condition on outreach_messages that is true for an
// email whose mailbox is not read; the same SQL runs on SQLite and Postgres.
export function unreadSend(read: { gmail: string | null; imap: string | null }): { sql: string; params: string[] } {
  const covered: string[] = [], params: string[] = []
  if (read.gmail) { covered.push('(smtp_message_id IS NULL AND (sent_from IS NULL OR lower(sent_from) = ?))'); params.push(read.gmail) }
  if (read.imap) { covered.push('(sent_from IS NOT NULL AND lower(sent_from) = ?)'); params.push(read.imap) }
  return { sql: `(sent_manually_at IS NULL${covered.length ? ` AND NOT (${covered.join(' OR ')})` : ''})`, params }
}
