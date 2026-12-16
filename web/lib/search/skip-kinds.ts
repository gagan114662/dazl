// The seller's own "don't approach" list: kinds of organisation the seller says are not buyers. Typed as one line of text in
// Settings, stored as typed (users.skip_kinds), and carried by every search first among its rival kinds. Nothing about
// any trade is written here: the words are the seller's.
export const SKIP_KINDS_MAX = 600
/** The text as it is stored: one line, trimmed, null when empty; undefined when it is not text or is too long. */
export function cleanSkipKinds(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length > SKIP_KINDS_MAX) return undefined
  return text || null
}
/** The kinds in the text, split where a person separates a list (commas, semicolons, new lines, "and"/"or" before the last). */
export function skipKinds(text: string | null | undefined): string[] {
  if (!text) return []
  const seen = new Set<string>(), out: string[] = []
  for (const part of text.split(/[,;\n]+|\s+(?:and|or)\s+/i)) {
    const kind = part.replace(/\s+/g, ' ').replace(/^[\s.:-]+|[\s.]+$/g, '').trim()
    const key = kind.toLowerCase()
    if (kind.length < 2 || kind.length > 80 || seen.has(key)) continue
    seen.add(key); out.push(kind)
    if (out.length >= 24) break
  }
  return out
}
