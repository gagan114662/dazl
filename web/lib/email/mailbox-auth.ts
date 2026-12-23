// How dazl signs in to a mailbox's servers: its app password, or (a mailbox connected with Microsoft sign-in, Refs #2402)
// an access token fetched for this one connection. Shared by the SMTP sender and the IMAP reader.
export type MailboxAuth = { password: string } | { accessToken: () => Promise<string> }

// Thrown by accessToken when the provider refused the stored sign-in: the person has to connect the mailbox again, as
// after a refused app password. Any other error from it means the provider could not be asked.
export class SignInRefused extends Error {
  constructor() { super('The mail provider refused the stored sign-in') }
}
