// #2350: an account brief made from what dazl saved about one lead. "Each factual statement can be checked against
// approved sources. Omit unsupported assertions and sensitive internal notes", and the file "reopens in DOCX software".
// The lead is the anonymised funding post in test/fixtures/lead-dates-2250 and the company inbox is the one UpGuard prints
// on its own home page (test/fixtures/buyer-pages); both are pages the companies published themselves.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { accountBrief, type BriefFact, type BriefLead } from '../lib/brief/account-brief.ts'
import { briefDocx } from '../lib/brief/docx.ts'
import { COMPANY_INBOX_LABEL } from '../lib/discover/card.ts'
import { unzip } from './helpers/unzip.ts'

const post = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string; text: string }
const QUOTE = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital"
assert.ok(post.text.includes(QUOTE), 'the quote is the post\'s own words')
const NOW = new Date('2026-12-23T16:00:00Z')
const lead: BriefLead = {
  company: post.company, company_domain: 'fieldcrew.example', source_kind: 'discover', name: null,
  signal: 'Fieldcrew raised a $10M Series A led by Harbor Point Capital.', source_url: post.url, evidence_excerpt: QUOTE,
  event_date: '2026-03-25', event_date_proof: 'page_bound', review_reason: null, human_confirmed_at: null,
}
const person: BriefFact = { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Founder & CEO', label: 'named on a public page', source_url: post.url }
const industry: BriefFact = { connector: 'sitecrawl', kind: 'industry', value: 'Construction payroll software', source_url: 'https://www.fieldcrew.example/' }

test('#2350: every statement in a brief names the page it came from', () => {
  assert.deepEqual(accountBrief(lead, [person, industry], { now: NOW }), {
    company: 'Fieldcrew', eventDate: '2026-03-25', leftOutNoSource: 0, leftOutUnconfirmed: 0,
    statements: [
      { section: 'why', text: 'Fieldcrew raised a $10M Series A led by Harbor Point Capital.', source: post.url, date: '2026-03-25' },
      { section: 'why', text: `The source says: “${QUOTE}”`, source: post.url, date: '2026-03-25' },
      { section: 'company', text: 'Website: fieldcrew.example', source: 'https://fieldcrew.example/', date: null },
      { section: 'company', text: 'Industry: Construction payroll software', source: 'https://www.fieldcrew.example/', date: null },
      { section: 'contact', text: 'Named on the source page: Dana Ruiz, Founder & CEO', source: post.url, date: null },
    ],
  })
})

test('#2350: a statement with no page to check it against is left out and counted', () => {
  // the lead's proof link is unreadable and its person is only the lead's stored name, with no page that names them
  const brief = accountBrief({ ...lead, source_url: 'proof page', name: 'Dana Ruiz' }, [industry], { now: NOW })
  assert.deepEqual(brief.statements.map(s => s.text), ['Website: fieldcrew.example', 'Industry: Construction payroll software'])
  assert.equal(brief.leftOutNoSource, 3)
})

test('#2350: a lead whose proof nobody has confirmed gives no signal or quote until the user checks it', () => {
  const inReview = accountBrief({ ...lead, review_reason: 'quote_unconfirmed' }, [person], { now: NOW })
  assert.deepEqual(inReview.statements.map(s => s.section), ['company', 'contact'])
  assert.equal(inReview.leftOutUnconfirmed, 2)
  // the date is the held signal's own date, proved on the page or not, so it is left out with it
  assert.equal(inReview.eventDate, null)
  assert.match(unzip(briefDocx(inReview, NOW)).get('word/document.xml')!.toString('utf8'), /Event date: not confirmed on the source page\./)
  const gateHeld = accountBrief(lead, [person], { now: NOW, gateHeld: true })
  assert.equal(gateHeld.leftOutUnconfirmed, 2)
  const checked = accountBrief({ ...lead, review_reason: 'quote_unconfirmed', human_confirmed_at: 1_798_000_000 }, [person], { now: NOW })
  assert.deepEqual(checked.statements.map(s => s.section), ['why', 'why', 'company', 'contact'])
  assert.equal(checked.eventDate, '2026-03-25')
  assert.equal(checked.leftOutUnconfirmed, 0)
})

test('#2350: a date the source page does not prove is said to be unconfirmed, never given', () => {
  const brief = accountBrief({ ...lead, event_date_proof: null }, [], { now: NOW })
  assert.equal(brief.eventDate, null)
  assert.deepEqual(brief.statements.filter(s => s.section === 'why').map(s => s.date), [null, null])
  const document = unzip(briefDocx(brief, NOW)).get('word/document.xml')!.toString('utf8')
  assert.match(document, /Event date: not confirmed on the source page\./)
})

test('#2350: a company inbox printed on the company\'s own site is stated with that page', () => {
  const home = 'https://www.upguard.com/'
  const brief = accountBrief({ company: 'UpGuard', company_domain: 'upguard.com', source_kind: 'discover', signal: null, source_url: home },
    [{ connector: 'discover', kind: 'email', value: 'sales@upguard.com', label: COMPANY_INBOX_LABEL, source_url: home }], { now: NOW })
  assert.deepEqual(brief.statements.filter(s => s.section === 'contact'),
    [{ section: 'contact', text: 'Company inbox printed on the source page: sales@upguard.com', source: home, date: null }])
})

test('#2350: the Word file is a valid package whose headings and source links a reader can follow', () => {
  const brief = accountBrief(lead, [person, industry], { now: NOW })
  const parts = unzip(briefDocx(brief, NOW))
  assert.deepEqual([...parts.keys()], ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'word/_rels/document.xml.rels', 'word/styles.xml', 'word/document.xml'])
  const document = parts.get('word/document.xml')!.toString('utf8')
  const styled = (style: string) => [...document.matchAll(new RegExp(`<w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">([^<]*)<`, 'g'))].map(m => m[1])
  assert.deepEqual(styled('Title'), ['Account brief: Fieldcrew'])
  assert.deepEqual(styled('Heading1'), ['Why now', 'Company', 'Contact', 'What this brief leaves out'])
  const rels = parts.get('word/_rels/document.xml.rels')!.toString('utf8')
  const target = new Map([...rels.matchAll(/Id="(rIdLink\d+)" Type="[^"]+\/hyperlink" Target="([^"]+)" TargetMode="External"/g)].map(m => [m[1], m[2]]))
  const linked = [...document.matchAll(/<w:hyperlink r:id="(rIdLink\d+)"[^>]*>.*?<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(m => [target.get(m[1]), m[2]])
  assert.deepEqual(linked, [[post.url, post.url], [post.url, post.url], ['https://fieldcrew.example/', 'https://fieldcrew.example/'],
    ['https://www.fieldcrew.example/', 'https://www.fieldcrew.example/'], [post.url, post.url]])
  assert.match(parts.get('docProps/core.xml')!.toString('utf8'), /<dc:title>Account brief: Fieldcrew<\/dc:title>.*<dc:language>en-US<\/dc:language>/)
  assert.match(parts.get('[Content_Types].xml')!.toString('utf8'), /PartName="\/word\/document.xml" ContentType="application\/vnd.openxmlformats-officedocument.wordprocessingml.document.main\+xml"/)
})

test('#2350: page text with markup or characters XML forbids is written as plain text, so Word still opens the file', () => {
  const brief = accountBrief(lead, [{ ...industry, value: 'R&D <tools>\u0001 for "crews"' }], { now: NOW })
  const document = unzip(briefDocx(brief, NOW)).get('word/document.xml')!.toString('utf8')
  assert.ok(document.includes('Industry: R&amp;D &lt;tools&gt; for &quot;crews&quot;'))
  assert.equal(document.includes('\u0001'), false)
})

test('#2350 #2347: the brief route, on a real store', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/tenant-route-loader.mjs', '--test', '--test-reporter=tap', './test/helpers/account-brief-route-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 90000 })
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /# pass 4/)
})
