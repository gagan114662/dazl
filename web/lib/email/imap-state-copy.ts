// What a person is told when reading replies from their own mailbox is failing (Refs #2122). Browser-safe: Settings
// and the Inbox both show it. The stored state ('sign_in', 'timeout', …; lib/outreach/mailbox.ts ImapState) is never
// shown as it is. While reading fails, the scheduled run sends nothing for the workspace: a follow-up must not go to
// someone whose reply or unsubscribe could not be read.
export function imapProblemLine(state: string | null | undefined): string | null {
  if (!state || state === 'ok') return null
  if (state === 'sign_in') return 'dazl could not read replies from your mailbox: it refused the app password on the last try. Follow-ups and automatic emails are on hold until replies can be read. Connect the mailbox again in Settings with a new app password.'
  return 'dazl could not read replies from your mailbox on its last try and will try again. Follow-ups and automatic emails are on hold until replies can be read. If this stays, check the incoming mail server in Settings and connect the mailbox again.'
}
