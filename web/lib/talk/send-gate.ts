// #2552: "send it" is the one message that mails someone, and the model reads it beside company names taken from public
// pages, which could carry words meant for the model. So a model reading of send is acted on only when the person's own
// message is a short command that names no lead and no number; otherwise the page shows the draft again with its Send it
// button for the person to press. Client-safe: Home's conversation imports it.
import { SEND_WORDS_MAX } from './limits.ts'

export function sendAsSaid(message: string, leads: string[]): boolean {
  const said = message.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!said || said.length > SEND_WORDS_MAX || /\p{Nd}/u.test(said)) return false
  return !leads.some(company => {
    const name = company.replace(/\s+/g, ' ').trim().toLowerCase()
    return name.length >= 3 && said.includes(name)
  })
}
