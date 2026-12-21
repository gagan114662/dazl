// Why follow-ups from a mailbox connected with an app password are not going out, in words for the person who owns it.
// No server imports: the sequences panel renders these in the browser.
import type { FollowupWait } from './mailbox.ts'

export const FOLLOWUP_WAIT_COPY: Record<FollowupWait, string> = {
  mailbox_disconnected: 'Your mailbox is not connected. Connect it again in Settings.',
  sender_changed: 'The first email went from a different mailbox than the one connected now. Connect that mailbox again in Settings.',
  mailbox_reading_off: 'dazl is not reading replies in your mailbox. Turn on reply reading in Settings.',
  mailbox_read_failed: 'dazl could not read your mailbox the last time it tried. Check its incoming server in Settings.',
  mailbox_reading_stale: 'dazl has not read your mailbox in the last two hours. Press Check replies now in Settings, or wait for the next automatic read.',
}
export const followupWaitCopy = (code: string | undefined): string | undefined => (FOLLOWUP_WAIT_COPY as Record<string, string>)[code ?? '']
