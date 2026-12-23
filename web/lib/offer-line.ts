// "What you sell" is stored as one line of at most OFFER_LINE_MAX characters (scan_jobs.offer enforces it), but a person
// describes a business in a few sentences. These make the short line without ever ending inside a word.
// Client-safe: no imports.
export const OFFER_LINE_MAX = 150
export const INTRODUCTION_MAX = 600

const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** At most max characters, ending between words. Text written without spaces is cut between characters. */
export function clipWords(value: string, max: number): string {
  const text = tidy(value)
  if (text.length <= max) return text
  const head = text.slice(0, max + 1)
  const space = head.lastIndexOf(' ')
  const cut = space > 0 ? head.slice(0, space) : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
  return cut.replace(/[\s,;:([{\u2013\u2014-]+$/u, '')
}

/** The stored line: the text itself when it fits, else the leading whole sentences that fit, else whole words. */
export function offerLine(value: unknown, max = OFFER_LINE_MAX): string {
  const text = typeof value === 'string' ? tidy(value) : ''
  if (text.length <= max) return text
  const ends = [...text.slice(0, max + 1).matchAll(/[.!?](?=\s)|[\u3002\uFF01\uFF1F]/gu)].map(m => m.index + 1).filter(end => end >= 20 && end <= max)
  if (ends.length) return text.slice(0, ends.at(-1))
  const cut = clipWords(text, max)
  // An offer cut inside a parenthesis is refused as incomplete (lib/scan/play-offer-text.ts), so drop the open part.
  const open = cut.lastIndexOf('(')
  return open > 2 && !cut.slice(open).includes(')') ? cut.slice(0, open).trim() : cut
}

/** A short label for a longer line: whole words, then an ellipsis. */
export function offerLabel(value: string, max = 80): string {
  const text = tidy(value)
  return text.length <= max ? text : clipWords(text, max - 1) + '\u2026'
}
