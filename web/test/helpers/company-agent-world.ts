// A small made-up world for the company-agent tests: a seller, a place and organisations that exist nowhere, with the pages
// their websites would print. Every name is invented so that nothing in the product can know it; the pages are what the
// proof checks read. Dates are written relative to today, so the tests hold on any day.
import type { CheckedLead } from '../../lib/discover/check.ts'
import type { AgentPage, SearchHit } from '../../lib/search/company-agent/tools.ts'
import type { ModelAnswer } from '../../lib/search/company-agent/agent.ts'
import type { SearchBrief } from '../../lib/search/company-agent/prompt.ts'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** The calendar day `offset` days from today, as YYYY-MM-DD. */
export const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
/** That day as a page prints it: "28 November 2026". */
export const printed = (iso: string): string => `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`

export const SELLER: Omit<SearchBrief, 'today'> = {
  offer: 'Refurbished pipe organs with yearly tuning visits', brief: 'pipe organ restorer in Zennorvale', place: 'Zennorvale',
  buyerTypes: ['recital venues'], buyingRoles: ['Keeper of Instruments'], rivalKinds: ['organ builders'],
}
export const brief = (): SearchBrief => ({ ...SELLER, today: day(0) })

export const HALL = 'https://quillfeatherhall.fixture.test'
export const NEWS_DAY = day(-12)
export const hallPages = (): AgentPage[] => [
  { url: `${HALL}/`, title: 'Quillfeather Hall', page_age: null, navigation_links: [`${HALL}/people`, `${HALL}/news/autumn-recital-season-announced`],
    text: 'Quillfeather Hall\nQuillfeather Hall is a recital venue in Zennorvale that stages chamber music every week.\nVisit us at 4 Lantern Row, Zennorvale.\nOur people\nNews' },
  { url: `${HALL}/people`, title: 'Our people | Quillfeather Hall', page_age: null,
    text: 'Our people\n\nMarisol Vandekamp, Keeper of Instruments\nmarisol.vandekamp@quillfeatherhall.fixture.test\n\nTobias Arkwright, Front of House\ntobias.arkwright@quillfeatherhall.fixture.test' },
  { url: `${HALL}/news/autumn-recital-season-announced`, title: 'Autumn recital season announced | Quillfeather Hall', page_age: null, published: NEWS_DAY,
    structured: [JSON.stringify({ '@context': 'https://schema.org', '@type': 'NewsArticle', headline: 'Autumn recital season announced', datePublished: `${NEWS_DAY}T09:00:00Z`, url: `${HALL}/news/autumn-recital-season-announced` })],
    text: `Autumn recital season announced\nPosted on ${printed(NEWS_DAY)}\nQuillfeather Hall has announced an autumn season of forty recitals.\nTickets go on sale next week.` },
]
export const HALL_PROOF = 'Quillfeather Hall is a recital venue in Zennorvale that stages chamber music every week.'
/** The record a careful agent ends with for Quillfeather Hall: everything in it is printed on the pages above. */
export const hallRecord = (): Record<string, string | null> => ({
  competitive_relation: 'end_buyer', primary_business_quote: null, primary_business_source_url: null, located_in: 'Zennorvale', area: 'in_named_place', canonical_company: null,
  domain: 'quillfeatherhall.fixture.test', evidence_url: `${HALL}/`, evidence_quote: HALL_PROOF, why: 'It stages music every week and keeps instruments that need care.',
  person: 'Marisol Vandekamp', title: 'Keeper of Instruments', person_source_url: `${HALL}/people`, email: 'marisol.vandekamp@quillfeatherhall.fixture.test', email_source_url: `${HALL}/people`, linkedin_url: null,
  reason: 'It announced an autumn season of forty recitals.', reason_quote: 'Quillfeather Hall has announced an autumn season of forty recitals.', reason_source_url: `${HALL}/news/autumn-recital-season-announced`, reason_date: NEWS_DAY,
})
export const candidate = (company: string, evidenceUrl: string, why = 'A recital venue that keeps instruments.'): CheckedLead => ({
  company, domain: null, signal: why, signal_date: null, evidence_url: evidenceUrl, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null,
  confidence: 'medium', why, proof: 'listed', proof_read_by: null, quote_on_page: false, signal_seen: false, claim_lacks: [], date_on_page: false, page_age: null, date: null, date_source: null,
})

/** A model that follows a script: each turn it is handed the prompt and how many turns came before, and says what to do. */
export function scripted(script: (prompt: string, turn: number) => unknown | Promise<unknown>, tokens = { input_tokens: 900, output_tokens: 120, cache_read_tokens: 3000, cache_write_tokens: 400, usd: 0.02 }) {
  const prompts: string[] = [], sent: Array<{ prefixChars: number; breakpoints: number[] }> = []
  const ask = async (prompt: string, opts: { prefixChars: number; breakpoints: number[]; signal: AbortSignal }): Promise<ModelAnswer> => {
    opts.signal.throwIfAborted()
    prompts.push(prompt)
    sent.push({ prefixChars: opts.prefixChars, breakpoints: [...opts.breakpoints] })
    const value = await script(prompt, prompts.length - 1)
    opts.signal.throwIfAborted()
    return { value, usage: { ...tokens } }
  }
  return { ask, prompts, sent }
}
/** The tools' two services as functions over fixed pages and fixed search answers, counting what they were asked. */
export function world(pages: AgentPage[], results: Record<string, SearchHit[]> = {}, slowMs = 0) {
  const searched: string[][] = [], read: string[] = []
  return {
    searched, read,
    deps: {
      search: async (queries: string[]) => { searched.push([...queries]); if (slowMs) await new Promise(r => setTimeout(r, slowMs)); return Object.fromEntries(queries.map(q => [q, results[q] ?? []])) },
      read: async (url: string) => { read.push(url); if (slowMs) await new Promise(r => setTimeout(r, slowMs)); return pages.find(p => p.url === url) ?? null },
    },
  }
}

/** Another made-up venue, with a website of its own that prints who keeps its instruments. */
export function venue(name: string) {
  const host = `${name.toLowerCase().replace(/[^a-z]/g, '')}.fixture.test`, base = `https://${host}`
  const keeper = `Keeper ${name.split(' ')[0]}son`, first = `keeper.${name.split(' ')[0].toLowerCase()}son`
  const proof = `${name} is a recital venue in Zennorvale that stages chamber music every week.`
  const pages: AgentPage[] = [
    { url: `${base}/`, title: name, page_age: null, navigation_links: [`${base}/people`], text: `${name}\n${proof}\nOur people` },
    { url: `${base}/people`, title: `Our people | ${name}`, page_age: null, text: `Our people\n\n${keeper}, Keeper of Instruments\n${first}@${host}` },
  ]
  const record: Record<string, string | null> = {
    competitive_relation: 'end_buyer', located_in: 'Zennorvale', area: 'in_named_place', domain: host, evidence_url: `${base}/`, evidence_quote: proof, why: 'It keeps instruments that need care.',
    person: keeper, title: 'Keeper of Instruments', person_source_url: `${base}/people`, email: `${first}@${host}`, email_source_url: `${base}/people`,
  }
  return { name, host, base, pages, record, proof, keeper, lead: candidate(name, `${base}/`) }
}
export const VENUES = ['Ashgrove Rooms', 'Bellwether Hall', 'Cinderford Rooms', 'Dunmorrow Hall', 'Eskerfield Rooms', 'Fallowmere Hall', 'Greywether Rooms', 'Hollinbrook Hall', 'Ironmoss Rooms']
