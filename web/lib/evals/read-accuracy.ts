// #2550: the accuracy set for a company read. A set is a few dozen companies of the company base whose own pages were saved once, with
// a label for each written from those pages before any reader ran:
//   people          current staff of this company that the saved pages name, with the title and the person's own address as printed,
//                   and `aliases` for another form of the name the pages also print for the same person (a short first name)
//   company_emails  every address the pages print that reaches this company: its staff or its desks
//   other_emails    addresses the pages print that are not this company's (a web designer, a platform, an association)
// A reader turns the same saved pages into one row a company (people, emails). Scoring compares rows with labels, so any reader, in
// any language, is scored the same way by writing its rows as JSON lines. Saved pages, labels and rows hold people's names and
// addresses: they stay on the search host, never in this repository or a shared CI artifact. Only counts are published.
import { buyerTitle, crawlSite, type Get } from '../connectors/sitecrawl.ts'
import { strictOwnContactCards } from '../connectors/strict-own-contacts.ts'
import { samePerson } from '../discover/enrich.ts'
import { sharedStaffMailboxes } from '../scan/fetch-page.ts'
import { revealEmails } from '../people/email-reveal.ts'

/** One saved answer of a site, as the product's fetch returned it; null when the fetch failed. */
export interface SavedResponse { status: number; body: string; finalUrl: string; redirect?: string; text?: string }
export interface SavedCompany { company_id: string; name: string; website: string; country: string; category: string; saved_at: number; responses: Record<string, SavedResponse | null> }
export interface Person { name: string; title: string | null; email: string | null }
export interface LabelledPerson extends Person { aliases?: string[] }
export interface Label { company_id: string; people: LabelledPerson[]; company_emails: string[]; other_emails: string[] }
export interface ReadRow { company_id: string; people: Person[]; emails: string[] }

/** The bare host a crawl reads: crawlJob's own form of a website (no scheme, path or www). */
export function siteHost(website: string): string | null {
  try { return new URL(website.includes('://') ? website : `https://${website}`).hostname.toLowerCase().replace(/^www\./, '') || null } catch { return null }
}

/** A Get that answers only from the saved responses. A URL that was never saved reads as a failed fetch and is listed in `missed`, so
 *  a replay that asks for more than the recording held says so instead of reading less in silence. */
export function replayGet(c: SavedCompany, missed: string[] = []): Get {
  return async url => {
    if (!Object.hasOwn(c.responses, url)) { missed.push(url); return null }
    const r = c.responses[url]
    return r ? { ...r } : null
  }
}

/** The product's site reader on saved pages, as crawlJob runs it for a search whose buyer roles are `who` (the request's "who",
 *  roles separated by ";"): crawlSite's three people and every company mailbox it finds, the mailbox a page prints for several named
 *  people and in its footer, and a person's own address only from the one strict contact card that prints that person with a buyer
 *  title. Without `who` it is the crawl of a search that names no roles, which keeps no person's address. This is what the reader finds
 *  on the pages, before crawlJob keeps one buyer and one company route for a lead. */
export async function readOld(c: SavedCompany, missed: string[] = [], who?: string): Promise<ReadRow & { pages: number; reason: string }> {
  const host = siteHost(c.website)
  if (!host) return { company_id: c.company_id, people: [], emails: [], pages: 0, reason: 'no_website' }
  const cards = new Map<string, ReturnType<typeof strictOwnContactCards>>(), shared = new Set<string>()
  // The pages crawlJob reads cards from: a plain https address on this site, read whole.
  const cardPage = (url: string) => { const u = URL.parse(url); return !!u && u.protocol === 'https:' && !u.port && !u.search && !u.hash && u.href === url && (u.hostname.replace(/^www\./, '') === host || u.hostname.endsWith(`.${host}`)) }
  const r = await crawlSite(host, replayGet(c, missed), 0, undefined, false, undefined, (html, url, status) => {
    if (status !== 200 || !cardPage(url) || cards.has(url)) return
    cards.set(url, strictOwnContactCards(html, host))
    for (const m of sharedStaffMailboxes(html)) shared.add(m)
  }, who, undefined, who ? { ownAbout: true } : null)
  const all = [...cards.values()].flat(), key = (v: string) => v.normalize('NFC').toLowerCase().replace(/\s+/g, ' ')
  const people = r.found.filter(f => f.kind === 'person').map(f => {
    const cut = f.value.indexOf(', '), name = cut < 0 ? f.value : f.value.slice(0, cut), title = cut < 0 ? null : f.value.slice(cut + 2)
    const exact = (cards.get(f.url) ?? []).filter(k => `${k.name}, ${k.quote}`.replace(/\s+/g, ' ') === f.value)
    const card = exact.length === 1 && who && buyerTitle(title ?? '', who) ? exact[0] : null, elsewhere = all.filter(k => k !== card)
    // crawlJob keeps no address when it is the shared mailbox, another card names this person with another title, prints the
    // address for someone else, or prints this name with another address.
    const email = card?.email && !shared.has(card.email.toLowerCase()) && !elsewhere.some(k => key(k.name) === key(card.name) && key(k.quote) !== key(card.quote)) && !elsewhere.some(k =>
      (k.email?.toLowerCase() === card.email!.toLowerCase() && key(k.name) !== key(card.name)) || (key(k.name) === key(card.name) && !!k.email && k.email.toLowerCase() !== card.email!.toLowerCase())) ? card.email : null
    return { name, title, email }
  })
  const emails = [...new Set([...r.found.filter(f => f.kind === 'email').map(f => f.value.toLowerCase()), ...shared])]
  return { company_id: c.company_id, people, emails, pages: r.pages, reason: r.reason }
}

const fold = (s: string) => ` ${s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
const mail = (s: string | null | undefined) => (s ?? '').trim().toLowerCase().replace(/^mailto:/, '')
// Addresses are taken out before a name is looked for: jane.doe@ folds to the words "jane doe", which is not the page naming her.
const ADDRESS = /[^\s<>"'()@]+@[^\s<>"'()]+/g
/** The same person: the product's own rule (first and last name, ignoring case, accents, a title and middle names), or the same
 *  printed name when a page gives only one word of it. */
export const samePrinted = (a: string, b: string) => samePerson(a, b) || (fold(a).trim() !== '' && fold(a) === fold(b))
const sameTitle = (a: string | null, b: string | null) => { const x = fold(a ?? ''), y = fold(b ?? ''); return x === y || (x.trim() !== '' && y.trim() !== '' && (x.includes(y) || y.includes(x))) }

// The address form the labelling sheets list for each page.
const MAILBOX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi
/** What every saved page of a company prints: its text with addresses taken out (for names), structured data included since the site
 *  reader reads people from it, and every whole address in its markup. */
export function printed(c: SavedCompany): { words: string; addresses: Set<string> } {
  const pages = Object.values(c.responses).filter((r): r is SavedResponse => !!r && r.status < 400 && !!r.body).map(r => revealEmails(r.body))
  // A page cut at the fetch's size limit can end inside a style or script, which then runs to the end.
  const text = pages.map(p => p.replace(/<script\b(?![^>]*application\/ld\+json)[\s\S]*?(?:<\/script>|$)|<style\b[\s\S]*?(?:<\/style>|$)/gi, ' ').replace(/<[^>]+>/g, ' '))
    .join(' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&')
  return { words: fold(text.replace(ADDRESS, ' ')), addresses: new Set(pages.flatMap(p => p.match(MAILBOX) ?? []).map(mail)) }
}
export type Printed = ReturnType<typeof printed>
const namePrinted = (p: Printed, name: string) => fold(name).trim() !== '' && p.words.includes(fold(name))
const addressPrinted = (p: Printed, email: string) => p.addresses.has(mail(email))

/** Labelled names and addresses that no saved page prints. A label holds only what the pages show, so each of these is a labelling error. */
export function unprinted(l: Label, p: Printed): { names: number; addresses: number } {
  return { names: l.people.flatMap(x => [x.name, ...x.aliases ?? []]).filter(n => !namePrinted(p, n)).length,
    addresses: [...l.people.map(x => x.email), ...l.company_emails, ...l.other_emails].filter((e): e is string => !!mail(e) && !addressPrinted(p, e!)).length }
}

export interface Score {
  companies: number
  people: { returned: number; right: number; titles_labelled: number; titles_right: number; pages_name: number; companies_right: number }
  person_emails: { returned: number; right: number; labelled: number; pages_print: number; companies_right: number }
  emails: { returned: number; right: number; others: number; pages_print: number; companies_right: number }
  not_on_page: number
}

/** One reader's rows against the labels, with `pages` the printed pages of every labelled company. A company with no row found
 *  nothing; a company labelled twice, or a reader's two rows for one company, is refused. Each returned person is matched to at most one labelled
 *  person (by its name or an alias); a title is right when one printed title holds the other; a person email is right only when it is that labelled person's own; an email is right when the pages print it for this
 *  company. A returned name or address that no saved page prints is counted as made up. */
export function score(labels: readonly Label[], rows: readonly ReadRow[], pages: ReadonlyMap<string, Printed>): Score {
  const by = new Map(rows.map(r => [r.company_id, r]))
  const twice = [labels.map(l => l.company_id), rows.map(r => r.company_id)].find(ids => new Set(ids).size !== ids.length)
  if (twice) throw new Error('a company is listed twice')
  const s: Score = { companies: 0, people: { returned: 0, right: 0, titles_labelled: 0, titles_right: 0, pages_name: 0, companies_right: 0 }, person_emails: { returned: 0, right: 0, labelled: 0, pages_print: 0, companies_right: 0 }, emails: { returned: 0, right: 0, others: 0, pages_print: 0, companies_right: 0 }, not_on_page: 0 }
  for (const l of labels) {
    const r = by.get(l.company_id) ?? { company_id: l.company_id, people: [], emails: [] }
    const page = pages.get(l.company_id)
    if (!page) throw new Error(`no saved pages for ${l.company_id}`)
    s.companies++
    if (l.people.length) s.people.pages_name++
    const own = l.people.filter(p => p.email)
    s.person_emails.labelled += own.length
    if (own.length) s.person_emails.pages_print++
    if (l.company_emails.length) s.emails.pages_print++
    const free = [...l.people]
    let rightPerson = false, rightPersonEmail = false
    for (const p of r.people) {
      s.people.returned++
      if (!namePrinted(page, p.name)) s.not_on_page++
      const at = free.findIndex(q => [q.name, ...q.aliases ?? []].some(n => samePrinted(p.name, n)))
      const match = at < 0 ? null : free.splice(at, 1)[0]
      if (match) {
        s.people.right++; rightPerson = true
        // A title is scored only where the label has one: a label leaves it out when no title is printed beside the name.
        if (match.title) { s.people.titles_labelled++; if (sameTitle(p.title, match.title)) s.people.titles_right++ }
      }
      if (!mail(p.email)) continue
      s.person_emails.returned++
      if (match && mail(match.email) === mail(p.email)) { s.person_emails.right++; rightPersonEmail = true }
    }
    const company = new Set(l.company_emails.map(mail)), others = new Set(l.other_emails.map(mail))
    const returned = new Set([...r.emails, ...r.people.map(p => p.email)].map(mail).filter(Boolean))
    let rightEmail = false
    for (const e of returned) {
      s.emails.returned++
      if (company.has(e)) { s.emails.right++; rightEmail = true } else if (others.has(e)) s.emails.others++
      if (!addressPrinted(page, e)) s.not_on_page++
    }
    if (rightPerson) s.people.companies_right++
    if (rightPersonEmail) s.person_emails.companies_right++
    if (rightEmail) s.emails.companies_right++
  }
  return s
}

const of = (n: number, d: number) => d ? `${n} of ${d} (${Math.round(n / d * 100)}%)` : `${n} of 0`

/** The published table: counts only, one row a reader. */
export function scoreTable(scores: readonly { reader: string; score: Score }[]): string {
  return ['| Reader | Companies | Right person found | Right people / returned | Right titles | Person email found | Right person emails / returned | Right email found | Right emails / returned | Not on any page |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...scores.map(({ reader, score: s }) => `| ${reader} | ${s.companies} | ${of(s.people.companies_right, s.people.pages_name)} | ${of(s.people.right, s.people.returned)} | ${of(s.people.titles_right, s.people.titles_labelled)} | ${of(s.person_emails.companies_right, s.person_emails.pages_print)} | ${of(s.person_emails.right, s.person_emails.returned)} | ${of(s.emails.companies_right, s.emails.pages_print)} | ${of(s.emails.right, s.emails.returned)} | ${s.not_on_page} |`)].join('\n')
}
