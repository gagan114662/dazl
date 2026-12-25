// How an address supplied by the paid lookup (paid-work-email.ts) is marked, so every surface can say where it came from. No imports: the
// card, the contact route and the browser all read it.
export const PROVIDER_EMAIL_LABEL = 'work email from Clay'
export const PROVIDER_EMAIL_SOURCE = 'https://www.clay.com/'
// The owner's words for it (2026-12-25): no page of the company printed the address.
export const PROVIDER_EMAIL_SAID = 'found by lookup, not on their website'
// Said beside it when dazl's own mailbox check recorded the domain as accepting any address.
export const PROVIDER_CATCH_ALL_SAID = 'catch-all domain'
