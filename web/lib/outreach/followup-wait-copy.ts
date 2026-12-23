// Why follow-ups from a mailbox connected with an app password are not going out, in words for the person who owns it.
// No server imports: the sequences panel renders these in the browser.
import type { FollowupWait } from './mailbox.ts'

export const FOLLOWUP_WAIT_COPY: Record<FollowupWait, string> = {
  mailbox_disconnected: 'Your mailbox is not connected. Connect it again in Settings.',
  sender_changed: 'The first email went from a different mailbox than the one dazl sends from now, so these follow-ups wait. They go on once that first mailbox is the one dazl sends from.',
  mailbox_reading_off: 'dazl is not reading replies in your mailbox. Turn on reply reading in Settings.',
  mailbox_read_failed: 'dazl could not read your mailbox the last time it tried. Check its incoming server in Settings.',
  mailbox_message_unread: 'Some messages in your mailbox were too large for dazl to read, and one may be a reply or an unsubscribe. Open your mailbox and check them. Stop the sequence of anyone who replied, opted out or whose email bounced. Then press Nothing else needs stopping on this page, which covers only the sequences listed on it. Follow-ups to emails sent before them wait until you do.',
  gmail_disconnected: 'This set started in Gmail, and Gmail is not the mailbox dazl sends from now. Connect Gmail again in Settings, or leave the set waiting.',
  mailbox_reading_stale: 'dazl has not read your mailbox in the last two hours. Press Check replies now in Settings, or wait for the next automatic read.',
}
export const followupWaitCopy = (code: string | undefined): string | undefined => (FOLLOWUP_WAIT_COPY as Record<string, string>)[code ?? '']
