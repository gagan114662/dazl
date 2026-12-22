// Personal mailbox providers: a published address there is not a business contact.
const CONSUMER = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.ca', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com'])

export const personalMailbox = (email: string): boolean => CONSUMER.has(email.trim().toLowerCase().split('@')[1])

export const NO_CONFIRMED_WORK_EMAIL = 'no confirmed work email'
export const WORK_EMAIL_CHECK_UNAVAILABLE = 'work email check unavailable'
