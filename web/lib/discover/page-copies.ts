import type { SeenPage } from './agent.ts'
import { externalHeading } from '../section-evidence.ts'

// One search can read the same address more than once: Claude's own reader, dazl's reader, the rendering reader, a re-read later
// in the research. The readings can disagree: one keeps the heading a contact is listed under, another flattens it away, or a
// later reading names another employer beside the same address. The newest reading stays the page; earlier readings with text
// ride along as its copies, so the other-employer check (lib/discover/enrich.ts) reads every one of them and a reading that
// lost the contrary evidence cannot hide it. Bounded: a page keeps at most this many copies.
const MAX_COPIES = 3

// lined is compared too: its line breaks alone can put an address on the line after a speakers heading.
const sameReading = (a: SeenPage, b: SeenPage) => a.text === b.text && a.title === b.title && (a.lined ?? null) === (b.lined ?? null) &&
  JSON.stringify(a.heading_sections ?? []) === JSON.stringify(b.heading_sections ?? []) &&
  JSON.stringify(a.structured_contacts ?? []) === JSON.stringify(b.structured_contacts ?? [])

// A copy never carries copies of its own: the page holds every reading in one flat list.
const single = (page: SeenPage): SeenPage => { const copy = { ...page }; delete copy.copies; return copy }

/** The newest reading of an address, keeping the earlier reading (and its own copies) beside it. */
export function withEarlierCopy(next: SeenPage, earlier: SeenPage | undefined): SeenPage {
  if (!earlier || earlier === next) return next
  const kept: SeenPage[] = []
  for (const page of [earlier, ...(earlier.copies ?? []), ...(next.copies ?? [])].map(single))
    if (page.text && !sameReading(page, next) && !kept.some(other => sameReading(other, page))) kept.push(page)
  const page = single(next)
  // Over the bound, the readings that can tie the address to another organisation stay first (a structured contact, or an outside
  // heading such as partners or speakers, as a heading or as a line of its own), then other headed readings, then flat ones; the
  // sort is stable, so newer stays first. Lines are read as the other-employer check reads them: lined, or the text's own lines.
  const outsideLine = (reading: SeenPage) => (reading.lined ?? reading.text ?? '').split(/\r?\n/).some(line => externalHeading(line.replace(/^#{1,6}\s*/, '').trim()))
  const rank = (reading: SeenPage) => reading.structured_contacts?.length || reading.heading_sections?.some(section => section.headings.some(externalHeading)) || outsideLine(reading) ? 0 : reading.heading_sections?.length ? 1 : 2
  return kept.length ? { ...page, copies: kept.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_COPIES) } : page
}

/** Every reading of a page: the page itself, then its earlier copies. */
export const pageReadings = (page: SeenPage): SeenPage[] => [page, ...(page.copies ?? [])]
