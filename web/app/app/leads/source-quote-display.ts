import { EMAIL_IN_TEXT_RE } from '../../../lib/outreach/published-email.ts'

export function sourceQuoteDisplay(text: string, recipient?: string | null): string {
  const shown = recipient?.trim().toLowerCase()
  return text.replace(EMAIL_IN_TEXT_RE, email => email.toLowerCase() === shown ? email : '[email in source]')
}
