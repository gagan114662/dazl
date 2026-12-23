// What a person is told when reading replies from their own mailbox is failing (Refs #2122). Browser-safe: Settings
// and the Inbox both show it. The stored state ('sign_in', 'timeout', …; lib/outreach/mailbox.ts ImapState) is never
// shown as it is. While reading fails, the scheduled run sends nothing for the workspace: a follow-up must not go to
// someone whose reply or unsubscribe could not be read.
// What a person is told when dazl passed over mail it could not read (too large even in part): how many, and to look
// in the mailbox themselves, since one of them may be a reply.
export function imapUnreadableLine(count: number): string | null {
  if (!(count > 0)) return null
  return count === 1
    ? 'One message in your mailbox this week was too large for dazl to read, so it was skipped. Open your mailbox to check it: it may be a reply.'
    : `${count} messages in your mailbox this week were too large for dazl to read, so they were skipped. Open your mailbox to check them: one may be a reply.`
}
// signIn: how the mailbox was connected. A Microsoft mailbox (Refs #2402) is connected again by signing in again.
export function imapProblemLine(state: string | null | undefined, signIn: 'app_password' | 'microsoft' | null = 'app_password'): string | null {
  if (!state || state === 'ok') return null
  if (state === 'sign_in') return signIn === 'microsoft'
    ? 'dazl could not read replies from your mailbox: Microsoft refused its sign-in on the last try. Follow-ups and automatic emails are on hold until replies can be read. In Settings, use Sign in with Microsoft again.'
    : 'dazl could not read replies from your mailbox: it refused the app password on the last try. Follow-ups and automatic emails are on hold until replies can be read. Connect the mailbox again in Settings with a new app password.'
  return 'dazl could not read replies from your mailbox on its last try and will try again. Follow-ups and automatic emails are on hold until replies can be read. If this stays, check the incoming mail server in Settings and connect the mailbox again.'
}
