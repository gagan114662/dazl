import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
// #1601 (seen on dazl.ai, 2026-12-19, on the Leads page of a finished search):
//   1. the header said "1 lead ready to contact" beside a filter reading "With contact 0 leads". The one lead's only
//      route was a LinkedIn profile. #2012 excludes that profile from Ready, without changing the filter that
//      counts published email or a company phone.
//   2. the search's line at the top printed the saved search as stored. It is now the person's words on one line:
//      only what the product itself appended is taken off it, it is cut between words, and the saved text in full
//      is one click away.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { discoverHeat, discoverState, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { contactTotals } from '../app/app/leads/result-contacts.ts'
import { allProspects, contactFilters, filterProspects } from '../app/app/leads/leads-table-filter.ts'
import { readyRoutes, readyRoutesLine } from '../app/app/leads/ready-routes.ts'
import { searchLabel, SEARCH_LABEL_CHARS } from '../app/app/leads/search-label.ts'
import { firstSearchBrief, welcomeQuery, type WelcomeRead } from '../lib/welcome.ts'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const day = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
const team = (id: string) => `https://${id}.example/our-team`
const base = (id: string) => ({ id: id.repeat(24), event_date: day, source_kind: 'discover', name: 'Jordan Fixture', company: `Fixture ${id}`, company_domain: `${id}.example`,
  signal: 'Fixture is opening a second office.', source_url: team(id), fit: 4, quarantined_at: null, review_reason: null })
const person = (id: string) => ({ connector: 'discover', kind: 'person', value: 'Jordan Fixture, Founder', label: 'named on a public page', source_url: team(id) })
const profile = { connector: 'discover', kind: 'linkedin', value: 'https://www.linkedin.com/in/jordan-fixture', label: 'linked from a public page', source_url: 'https://www.linkedin.com/in/jordan-fixture' }
const email = (id: string) => ({ connector: 'discover', kind: 'email', value: `jordan.fixture@${id}.example`, label: PAGE_PROVEN_EMAIL_LABEL, source_url: team(id), source_date: day })

const linkedinOnly = { ...base('a'), enrichments: [person('a'), profile] }
const withEmail = { ...base('b'), enrichments: [person('b'), email('b'), acceptedMailbox(email('b').value)] }
const noRoute = { ...base('c'), enrichments: [person('c')] }
const all = [linkedinOnly, withEmail, noRoute] as never[]

// The table's own projection: the contact the row shows is what the filter counts.
function pills(leads: never[]) {
  const totals = contactTotals(leads)
  const rows = (leads as { id: string; company: string }[]).map(l => ({ c: { company: l.company }, person: null, contact: totals.byLead.get(l.id) }))
  return filterProspects(rows, allProspects).counts
}

test('#1601 only the confirmed work mailbox gets the Ready badge', () => {
  assert.equal(discoverState(linkedinOnly as never), 'ready_linkedin')
  assert.equal(discoverState(withEmail as never), 'ready_email')
  assert.equal(discoverState(noRoute as never), 'no_contact')
  assert.deepEqual(all.map(l => discoverHeat(l) !== null), [false, true, false], '#2012: a profile is a manual contact, not Ready')
})

test('#1601 the header count says how its leads are reached, and the filter is named for what it counts', () => {
  const routes = readyRoutes(all)
  assert.deepEqual(routes, { ready: 1, email: 1, linkedin: 1, request: 0 })
  assert.equal(readyRoutesLine(routes), 'Not counted above: 1 on LinkedIn')
  // the filter still counts a published email or a company phone, as before: only the email lead
  assert.deepEqual(pills(all), { all: 3, contact: 1, email: 1, phone: 0 })
  assert.deepEqual(contactFilters.map(([key, label]) => `${label} ${pills(all)[key]}`), ['All 3', 'Email or phone 1', 'Email 1', 'Phone 0'])
})

test('#1601 a LinkedIn-only search has zero Ready and a separate LinkedIn line beside "Email or phone 0"', () => {
  const routes = readyRoutes([linkedinOnly] as never[])
  assert.equal(routes.ready, 0)
  assert.equal(readyRoutesLine(routes), 'Not counted above: 1 on LinkedIn')
  assert.equal(pills([linkedinOnly] as never[]).contact, 0)
})

test('#1601 every ready lead by email: nothing to add beside the count; a rejected lead is not counted', () => {
  assert.equal(readyRoutesLine(readyRoutes([withEmail] as never[])), null)
  assert.equal(readyRoutes([{ ...linkedinOnly, quarantined_at: 1 }] as never[]).ready, 0)
})

test('#1601 the page renders the one count from the same rule and the routes under it', () => {
  const page = read('app/app/leads/leads-client.tsx')
  assert.match(page, /const readyToContact = routes\.ready\b/)
  assert.match(page, /data-testid="lead-ready-routes"/)
})

// ---- the search's line ----

const read0: WelcomeRead = { sells: 'x', summary: 's', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [], source: '' }
const graphemes = (s: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map(g => g.segment)

test('#1601 the place a suggested search appended twice is said once; the saved text stays whole', () => {
  // built by the product's own suggestion (lib/welcome.ts), not typed: the buyer group already ends with the place
  const profile = { ...read0, who: ['roofing contractors in Denver, Colorado'], where: ['Denver, Colorado'] }
  const saved = welcomeQuery(profile)!
  assert.equal(saved, 'roofing contractors in Denver, Colorado, Denver, Colorado')
  assert.deepEqual(searchLabel(saved, profile), { text: 'roofing contractors in Denver, Colorado', full: saved })
  // the same words without that profile were typed by the person: nothing is removed
  assert.deepEqual(searchLabel(saved), { text: saved, full: null })
  assert.deepEqual(searchLabel(saved, { ...profile, who: ['roofers'] }), { text: saved, full: null })
  // a suggestion whose place is not already said keeps it
  const once = { ...read0, who: ['roofing contractors'], where: ['Denver, Colorado'] }
  assert.deepEqual(searchLabel(welcomeQuery(once)!, once), { text: 'roofing contractors, Denver, Colorado', full: null })
})

test('#1601 the person\'s repeated words, commas and numbers are their text', () => {
  for (const typed of ['restaurants in New York, New York', 'software engineers, engineers', 'companies with 1,000 employees, 1,000 customers',
    'finance leads in Portland, Oregon and Portland, Maine',
    // production wording, 2026-12-19: the trailing size is a stored profile value, not a repeat the product can prove
    'small marketing agencies and marketing agency owners handling their own finances in marketing, advertising and creative services, small']) {
    assert.deepEqual(searchLabel(typed, { where: ['New York'], who: ['restaurants'] }), { text: typed, full: null }, typed)
  }
})

test('#1601 a colon the person typed is not a label', () => {
  for (const typed of ['Find dentists in Ohio: hiring now', 'Looking for roofers: must have a second site', 'Dentists in Ohio: hiring now',
    'Seller offer: bookkeeping for agencies. Signal focus: hiring a finance manager', 'Clinics using https://booking.example: switching soon']) {
    assert.deepEqual(searchLabel(typed), { text: typed, full: null }, typed)
  }
  const lines = 'Dentists: Ohio\nClinics: Texas'
  assert.deepEqual(searchLabel(lines), { text: 'Dentists: Ohio Clinics: Texas', full: null })
})

test('#1601 only the filters the product appends to a first search leave the line; the saved text keeps them', () => {
  const brief = firstSearchBrief({ ...read0, signals: ['hiring a bookkeeper', 'opening a second office'], exclude: ['franchises'] }, 'Owners of small accounting firms in Leeds', { signals: true, exclude: true })!
  assert.equal(brief, 'Owners of small accounting firms in Leeds. Signs to look for: hiring a bookkeeper; opening a second office. Skip: franchises')
  assert.deepEqual(searchLabel(brief), { text: 'Owners of small accounting firms in Leeds', full: brief })
  const skipOnly = 'Owners of small accounting firms in Leeds. Skip: franchises'
  assert.deepEqual(searchLabel(skipOnly), { text: 'Owners of small accounting firms in Leeds', full: skipOnly })
})

test('#1601 a long request is cut between words with an ellipsis, and the saved text is exactly what was written', () => {
  const request = 'Founders and operations leads at independent veterinary clinics with two to five locations that announced a new site, a new practice manager or a move to new booking software in the last ninety days, anywhere in the north of England or southern Scotland'
  const { text, full } = searchLabel(request)
  assert.ok(text.endsWith('…'))
  const kept = text.slice(0, -1)
  assert.ok(kept.length <= SEARCH_LABEL_CHARS && kept.length > SEARCH_LABEL_CHARS - 20, `${kept.length} characters`)
  assert.ok(request.startsWith(kept), 'the person\'s own words, unchanged')
  assert.match(request[kept.length], /[\s,]/, 'cut between words, never inside one')
  assert.doesNotMatch(kept, /[,;:.\s]$/)
  assert.equal(full, request)
  // line breaks are kept in the full text, and a short request has nothing to expand
  const broken = `${request}\n\nOnly owner-run   clinics.`
  assert.equal(searchLabel(`  ${broken}  `).full, broken)
  assert.deepEqual(searchLabel('  Dental practice owners in Ohio\n opening a new location '), { text: 'Dental practice owners in Ohio opening a new location', full: null })
  assert.deepEqual(searchLabel('1,000 employees or more', null, 5), { text: '1,000…', full: '1,000 employees or more' })
})

test('#1601 text without spaces is cut on whole characters, near the limit', () => {
  const cjk = '東京都内で新しい店舗を開く予定の歯科医院の院長を探しています。'.repeat(12)
  const shown = searchLabel(cjk)
  const kept = shown.text.slice(0, -1)
  assert.ok(shown.text.endsWith('…') && cjk.startsWith(kept))
  assert.ok(graphemes(kept).length <= SEARCH_LABEL_CHARS && graphemes(kept).length > SEARCH_LABEL_CHARS - 20, `${graphemes(kept).length} characters`)
  assert.equal(shown.full, cjk)
  // a family emoji (several code points joined) and a letter with a combining mark are never split
  const family = '👩‍👩‍👧‍👦', accented = 'e\u0301'
  for (const unit of [family, accented]) {
    const long = unit.repeat(200)
    const cutText = searchLabel(long).text.slice(0, -1)
    const parts = graphemes(cutText)
    assert.ok(parts.length > 0 && parts.length <= SEARCH_LABEL_CHARS)
    assert.ok(parts.every(part => part === unit), 'only whole characters')
    assert.equal(cutText, unit.repeat(parts.length))
  }
  assert.equal(searchLabel(family.repeat(3), null, 2).text, family.repeat(2) + '…')
})

test('#1601 an empty or whitespace-only search has no line', () => {
  for (const blank of ['', '   ', ' \n\t ', null, undefined]) assert.deepEqual(searchLabel(blank), { text: '', full: null })
})

// The component the page mounts, rendered (react-dom/server) in a child process: node --test cannot strip .tsx.
test('#1601 the rendered line: the short text, and the saved search in full inside a disclosure only when something is left out', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/search-line-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 3\b/, r.stdout)
  assert.match(r.stdout, /# fail 0\b/, r.stdout)
  assert.match(read('app/app/leads/leads-client.tsx'), /import \{ SearchLine \} from '\.\/search-line'/, 'the page mounts that component')
})
