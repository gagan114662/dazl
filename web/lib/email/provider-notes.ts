// What the two mail providers most people use require of an app password (Refs #2122), so a refused sign-in says what to
// do instead of only that it failed. Browser-safe. Only the server's name is looked at; nothing is refused here: the
// sign-in is always tried, because what a provider allows can differ by account.
//   Microsoft: Exchange Online takes no password sign-in for IMAP, app passwords included, and nobody can turn it back
//     on; for SMTP it is being switched off (off by default for existing tenants from the end of December 2026, an
//     administrator can turn it on again). Outlook.com requires Microsoft's own sign-in for both.
//     learn.microsoft.com/exchange/clients-and-mobile-in-exchange-online/deprecation-of-basic-authentication-exchange-online
//     support.microsoft.com/outlook/pop-imap-and-smtp-settings-for-outlook-com
//   Google: an app password needs 2-Step Verification, and a work or school account may not offer it.
//     support.google.com/accounts/answer/185833
const under = (host: string, domains: string[]) => {
  const h = host.trim().toLowerCase()
  return domains.some(d => h === d || h.endsWith(`.${d}`))
}
const isMicrosoft = (host: string) => under(host, ['office365.com', 'outlook.com', 'hotmail.com', 'live.com'])
const isGoogle = (host: string) => under(host, ['gmail.com', 'googlemail.com'])

// An app password as it was copied. A copied gap can be a non-breaking space, which no mail sign-in accepts; Google
// shows its 16 letters in four groups that are not part of the password. Anything else is left as typed.
export function cleanAppPassword(password: string, host: string): string {
  const plain = password.replace(/[\u00a0\u202f]/g, ' ')
  return isGoogle(host) && /^\s*[a-z]{4}(?: [a-z]{4}){3}\s*$/i.test(plain) ? plain.replace(/\s/g, '') : plain
}

// Why the mailbox was not connected, after its server refused the sign-in or could not be reached. host: that server.
// microsoft: this server offers Microsoft sign-in (Refs #2402), so a Microsoft mailbox is pointed to it.
export function connectFailure(part: 'outgoing' | 'incoming', host: string, microsoft = false): string {
  if (part === 'incoming') return isMicrosoft(host)
    ? `Microsoft does not accept app passwords for reading mail, so nothing was saved. ${microsoft ? 'Use Sign in with Microsoft above to send and read replies. ' : ''}To connect for sending only, leave the incoming mail server empty, or remove the saved one first.`
    : 'dazl could sign in to send, but not to the incoming mail server, so nothing was saved. Check its name, and that the app password has only plain letters, numbers and symbols. To connect for sending only, leave it empty, or remove the saved incoming server first.'
  if (isMicrosoft(host)) return microsoft
    ? 'Microsoft refused the sign-in, so nothing was saved. Use Sign in with Microsoft above instead of an app password. On Microsoft 365, an administrator may also be able to turn on SMTP sign-in with a password for your mailbox.'
    : 'Microsoft refused the sign-in, so nothing was saved. Outlook.com asks for Microsoft’s own sign-in, which dazl does not have yet. On Microsoft 365, an administrator may be able to turn on SMTP sign-in with a password for your mailbox.'
  if (isGoogle(host)) return 'Google refused the sign-in, so nothing was saved. Use a 16-letter app password, not your regular one. It needs 2-Step Verification, and a work or school account may not allow it.'
  return 'dazl could not sign in to that mailbox, so nothing was saved. Check the server, email address and app password.'
}

// What Settings says after Microsoft's sign-in page sent the person back (Refs #2402), from the one word the callback
// puts in ?microsoft= (app/api/microsoft/callback/route.ts). null: not a word the callback sends.
const MICROSOFT_RETURN: Record<string, string> = {
  connected: 'Mailbox connected with Microsoft sign-in. dazl can send from it and, once reply reading is on, read replies and delivery notices.',
  send_only: 'Mailbox connected for sending only. Microsoft did not let dazl read it over IMAP, so check its inbox for replies yourself. On Microsoft 365, an administrator can turn IMAP on for the mailbox; then sign in again.',
  denied: 'Microsoft sign-in was cancelled. Nothing was saved.',
  smtp_refused: 'Microsoft refused to let dazl send from this mailbox, so nothing was saved. On Microsoft 365, an administrator has to allow authenticated SMTP for it; then sign in again.',
  refused: 'Microsoft did not give dazl permission to send email, so nothing was saved. Sign in again and accept the permissions.',
  no_address: 'That Microsoft account has no email address, so nothing was saved. Sign in with the account of the mailbox you send from.',
  state: 'That sign-in expired or was started in another window, so nothing was saved. Try again.',
  config: 'Microsoft sign-in is not set up yet. Nothing was saved.',
  error: 'Microsoft sign-in did not finish, so nothing was saved. Try again.',
}
export const microsoftReturnLine = (word: string | null): string | null => (word && Object.hasOwn(MICROSOFT_RETURN, word) ? MICROSOFT_RETURN[word] : null)
