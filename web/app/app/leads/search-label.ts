import { beforeSkip, SIGNAL_LABEL } from '../../../lib/scan/brief-parts.ts'
import { welcomePlace, welcomeQuery } from '../../../lib/welcome.ts'

// The one line that names a search at the top of its Leads page (#1601). It is the saved search text as the person
// wrote it, with only what the product itself added taken off the line:
//   - the reviewed filters a first search appends (". Signs to look for: …", ". Skip: …", lib/welcome.ts firstSearchBrief);
//   - the place a suggested search ends with (lib/welcome.ts suggestion) when the words before it already end with it.
// A colon, a comma or a repeated word the person typed is their text and stays. A long line is cut between words,
// never inside a character. `full` is the saved text exactly as stored whenever the line leaves any of it out.
export const SEARCH_LABEL_CHARS = 140

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
type Profile = { who?: unknown; industries?: unknown; sizes?: unknown; where?: unknown } | null | undefined
const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

// Only a search that IS the suggestion built from this profile had its place appended by the product.
function withoutRepeatedPlace(line: string, profile: Profile): string {
  const where = list(profile?.where)
  const suffix = welcomePlace(where)
  if (!suffix || !line.endsWith(suffix)) return line
  const generated = welcomeQuery({ sells: '', summary: '', who: list(profile?.who), industries: list(profile?.industries), sizes: list(profile?.sizes), where, signals: [], exclude: [], source: '' })
  if (generated !== line) return line
  const before = line.slice(0, -suffix.length), place = suffix.slice(2)
  const at = before.length - place.length
  if (at < 0 || before.slice(at).toLowerCase() !== place.toLowerCase() || (at > 0 && /[\p{L}\p{N}]/u.test(before[at - 1]))) return line
  return before
}

// At most `max` characters as a person counts them (grapheme clusters), ending after a whole word when there is one.
function cut(line: string, max: number): string {
  let end = 0, count = 0
  for (const g of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)) {
    if (++count > max) break
    end = g.index + g.segment.length
  }
  if (count <= max) return line
  let word = 0
  for (const w of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(line)) {
    const stop = w.index + w.segment.length
    if (stop > end) break
    if (w.isWordLike) word = stop
  }
  return line.slice(0, word || end).replace(/[\s\p{P}]+$/u, '') + '…'
}

export function searchLabel(query: string | null | undefined, profile?: Profile, max = SEARCH_LABEL_CHARS): { text: string; full: string | null } {
  const raw = (query ?? '').trim()
  const saved = squash(raw)
  const line = withoutRepeatedPlace(beforeSkip(saved).split('. ' + SIGNAL_LABEL, 1)[0], profile)
  const text = cut(line, max)
  return { text, full: text === saved ? null : raw }
}
