import { SIGNAL_LABEL, SKIP_LABEL } from '../../../lib/scan/brief-parts.ts'

// The one line that names a search at the top of its Leads page (#1601). The saved search text can be the person's
// own request, a suggestion generated from their profile, a first-search brief with reviewed filters appended, or
// labelled fields. The line is the request in the person's words: no field labels, nothing said twice after a comma,
// cut between words. `full` is the complete clean text when the line leaves any of it out, otherwise null.
export const SEARCH_LABEL_CHARS = 140

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
const bare = (s: string) => squash(s).replace(/[.;,\s]+$/, '')
const fold = (s: string) => squash(s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' '))

// A label is one to four words and a colon, at the start of the text or of a line, or capitalised after a sentence.
const FIELD = /(?:(?:^|\n)[^\S\n]*(\p{L}[\p{L}'’-]*(?:[^\S\n]+[\p{L}'’-]+){0,3})|(?<=[.;!?])\s+(\p{Lu}[\p{L}'’-]*(?:[^\S\n]+[\p{L}'’-]+){0,3})):\s+/gu
const FILTERS = [SIGNAL_LABEL, SKIP_LABEL].map(label => label.replace(/:\s*$/, ''))
const REQUEST = /\b(?:request|search|audience|looking for|find)\b/i

type Section = { label: string | null; value: string }

// One colon in a sentence ("Dentists in Ohio: hiring now") is the person's punctuation. A label is read as a field
// only when it is one of the product's own filter labels, names the request, or the text has several labels.
function sections(query: string): Section[] {
  const text = query.replace(/\r/g, '').trim()
  const found = [...text.matchAll(FIELD)].map(m => ({ at: m.index, end: m.index + m[0].length, label: squash(m[1] ?? m[2]) }))
  const unknown = found.filter(f => !FILTERS.includes(f.label) && !REQUEST.test(f.label)).length
  const fields = found.filter(f => FILTERS.includes(f.label) || REQUEST.test(f.label) || unknown > 1)
  const out: Section[] = []
  let label: string | null = null, from = 0
  const push = (to: number) => { const value = bare(text.slice(from, to)); if (value) out.push({ label, value }) }
  for (const f of fields) { push(f.at); label = f.label; from = f.end }
  push(text.length)
  return out
}

// "dental practices in Austin, Austin, Texas" names the place once. A part after a comma, or a trailing "in <place>",
// is left out when the words before it already say exactly that.
const PLACE = /\s+(?=(?:in|near|around|en|au|aux)\s)/iu
function once(line: string): string {
  const kept: string[] = []
  let seen = ' '
  for (const clause of line.split(/\s*,\s*/)) {
    const parts: string[] = []
    for (const part of clause.split(PLACE)) {
      const key = fold(part)
      if (!key) continue
      if (parts.length + kept.length > 0 && seen.includes(` ${key} `)) continue
      parts.push(part.trim())
      seen += key + ' '
    }
    if (parts.length) kept.push(parts.join(' '))
  }
  return kept.join(', ')
}

function cut(line: string, max: number): string {
  if (line.length <= max) return line
  const head = line.slice(0, max + 1)
  const at = head.lastIndexOf(' ')
  return (at > 0 ? head.slice(0, at) : line.slice(0, max)).replace(/[\s,;:.(–-]+$/, '') + '…'
}

export function searchLabel(query: string | null | undefined, profile?: { request?: unknown; summary?: unknown } | null, max = SEARCH_LABEL_CHARS): { text: string; full: string | null } {
  const all = sections(query ?? '')
  const filters = all.filter(s => s.label !== null && FILTERS.includes(s.label))
  const fields = all.filter(s => s.label !== null && !FILTERS.includes(s.label))
  const saved = [profile?.request, profile?.summary].find((v): v is string => typeof v === 'string' && !!v.trim())
  const own = all.find(s => s.label === null)?.value
    ?? fields.find(s => REQUEST.test(s.label!))?.value
    ?? (saved ? bare(saved) : fields.map(s => s.value).join('; '))
  const line = once(own)
  const text = cut(line, max)
  const full = [line, ...filters.map(s => `${s.label}: ${s.value}`)].filter(Boolean).join('. ')
  return { text, full: full === text ? null : full }
}
