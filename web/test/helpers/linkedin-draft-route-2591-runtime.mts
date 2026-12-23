// #2591 row 6 (LinkedIn: finds and drafts; the customer sends), through the real route handlers. A discovery lead whose named buyer's
// LinkedIn profile the search found, and that has no published email, already shows "Message on LinkedIn". With DAZL_LINKEDIN_DRAFTS=1
// it also gets a connection note and a message, written by the email draft's composer from the same facts. Off by default.
// dazl sends, posts and connects nothing: the route only reads, writes no row and makes no outbound request.
// Fixture: the anonymised company blog post in test/fixtures/lead-dates-2250/funding-blog.json (names and links already replaced
// there), its date moved to yesterday so the lead is inside the dated-reason window. Throwaway SQLite, mocked session.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { addEnrichment } from '../../lib/connectors/store.ts'
import * as draftRoute from '../../app/api/leads/[lead]/linkedin-draft/route.ts'
import * as leadsRoute from '../../app/api/leads/route.ts'

delete process.env.DAZL_LINKEDIN_DRAFTS
const post = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string; text: string }
const EXCERPT = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."
assert.ok(post.text.includes(EXCERPT), 'the excerpt is the fixture page\'s own words')
const PROFILE = 'https://www.linkedin.com/in/dana-ruiz-example/'
const now = Math.floor(Date.now() / 1000)
const day = new Date((now - 86_400) * 1000).toISOString().slice(0, 10)
// The email composer's opener for a dated news lead, said back with the day the page printed (here: the fixture's shifted day).
const SAID = `I saw the ${new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(day))} news about Fieldcrew.`
const NOTE = `Hi Dana, ${SAID} I would be glad to connect.`
const MESSAGE = `Hi Dana,\n\n${SAID}\n\nAt Harbor Hiring, we help newly funded software companies hire their first sales team. That news is why I'm writing to you.\n\nOpen to a quick chat?\n\nThanks,\nHarbor Hiring`

const db = new Database(':memory:')
migrateAllSqlite(db)
setScanDb(db)
for (const t of ['A', 'B']) db.prepare("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, 'owner', 0)").run(t, t)

// No outbound call of any kind: nothing here talks to LinkedIn, a search provider or a model.
const outbound: string[] = []
globalThis.fetch = (async (u: string) => { outbound.push(String(u)); throw new Error(`unexpected outbound call ${u}`) }) as typeof fetch

const JOB = 'a'.repeat(24)
db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, seller)
  VALUES (?, 'A', 'Workspace', 'software', '-', 'Construction software companies that just raised money', 'running', 'We help newly funded software companies hire their first sales team')`).run(JOB)
// A second search that names no offer, in a workspace that saved none: dazl does not invent one.
const NO_OFFER_JOB = 'c'.repeat(24)
db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status)
  VALUES (?, 'A', 'Workspace', 'software', '-', 'Construction software companies that just raised money', 'running')`).run(NO_OFFER_JOB)
let n = 0
function lead(o: { job?: string; linkedin?: boolean; profile?: string; email?: boolean; proof?: string | null; timing_note?: string | null } = {}): string {
  const id = (++n).toString(16).padStart(24, 'b')
  db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt,
    event_date, event_date_proof, date_status, timing_note, source_kind, signal_kind, score, confidence, fit, intent)
    VALUES (?, ?, 'Dana Ruiz', ?, 'fieldcrew.example', 'Raised a $10M Series A to build back-office software for specialty contractors', ?, ?, ?, ?, 'unverified', ?, 'discover', 'raised_funding', 85, 85, 4, 4)`)
    .run(id, o.job ?? JOB, post.company, post.url, EXCERPT, day, o.proof === undefined ? 'page_bound' : o.proof, o.timing_note ?? null)
  const rows: [string, string, string][] = [['person', 'Dana Ruiz, Founder & CEO', 'named on a public page']]
  if (o.linkedin !== false) rows.push(['linkedin', o.profile ?? PROFILE, 'linked from a public page'])
  if (o.email) rows.push(['email', 'dana@fieldcrew.example', 'published on a public page'])
  for (const [kind, value, label] of rows) addEnrichment(db, 'A', id, { kind, value, label, connector: 'discover', confidence: null, source_url: post.url, source_date: day, retrieved_at: now })
  return id
}
const ready = lead(), noProfile = lead({ linkedin: false }), indexDated = lead({ proof: null, timing_note: 'The page prints no date. This is the day the search index dates the page.' }), rejected = lead()
const companyPage = lead({ profile: 'https://www.linkedin.com/company/fieldcrew-example/' }), unconfirmed = lead(), optedOut = lead({ email: true }), noOffer = lead({ job: NO_OFFER_JOB })
db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id IN (?, ?)").run(JOB, NO_OFFER_JOB)
db.prepare('UPDATE leads SET quarantined_at = ? WHERE id = ?').run(now, rejected)
db.prepare("UPDATE leads SET review_reason = 'quote_unconfirmed' WHERE id = ?").run(unconfirmed)
db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('A', 'dana@fieldcrew.example', 'manual')").run()

const asUser = (id: string | null) => setUser(id ? { id, business_name: id === 'A' ? 'Harbor Hiring' : 'Other Co' } : null)
const get = (id: string) => draftRoute.GET(new NextRequest(`http://localhost/api/leads/${id}/linkedin-draft`), { params: Promise.resolve({ lead: id }) })
const leadsFlag = async () => ((await (await leadsRoute.GET(new NextRequest(`http://localhost/api/leads?job_id=${JOB}`))).json()) as { linkedin_drafts?: unknown }).linkedin_drafts
const written = () => JSON.stringify(['outreach_messages', 'sequences', 'sequence_steps', 'sequence_linkedin_steps', 'lead_enrichments', 'leads'].map(t => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()))

test("'GET /api/leads/[lead]/linkedin-draft' is off by default: no draft, and the leads list does not offer one", async () => {
  asUser(null)
  assert.equal((await get(ready)).status, 401, 'signed out first, before the flag')
  asUser('A')
  const off = await get(ready)
  assert.equal(off.status, 404)
  assert.equal(await leadsFlag(), false)
})

test('with the flag on, the named buyer gets a connection note and a message from the email composer; nothing is written or sent', async () => {
  process.env.DAZL_LINKEDIN_DRAFTS = '1'
  try {
    asUser('A')
    assert.equal(await leadsFlag(), true)
    const before = written()
    const res = await get(ready)
    assert.equal(res.status, 200, await res.clone().text())
    const d = await res.json() as { name: string; profile: string; note: string; message: string; note_max: number }
    assert.equal(d.name, 'Dana Ruiz')
    assert.equal(d.profile, PROFILE, 'the profile the search stored, never one built from the name')
    assert.equal(d.note_max, 200)
    assert.equal(d.note, NOTE)
    assert.ok(d.note.length <= 200)
    assert.equal(d.message, MESSAGE)
    for (const text of [d.note, d.message]) {
      assert.doesNotMatch(text, /https?:|www\.|linkedin\.com/i, 'no link in the words')
      assert.doesNotMatch(text, /\bemail\b/i, 'a LinkedIn-only lead is never told an email was sent')
    }
    assert.equal(written(), before, 'the draft writes nothing')
    assert.deepEqual(outbound, [])
  } finally { delete process.env.DAZL_LINKEDIN_DRAFTS }
})

test("with the flag on, B with A's lead id gets not found; a lead with no personal profile, unconfirmed proof, a held date, a rejection or an opt-out gets its reason; with no offer or company name it says what to add", async () => {
  process.env.DAZL_LINKEDIN_DRAFTS = '1'
  try {
    const before = written()
    asUser('B')
    const other = await get(ready)
    assert.equal(other.status, 404)
    assert.doesNotMatch(await other.text(), /Dana|Fieldcrew|dana-ruiz/)
    asUser('A')
    for (const [id, code] of [[noProfile, 'no_linkedin_profile'], [companyPage, 'no_linkedin_profile'], [unconfirmed, 'lead_not_verified'], [indexDated, 'lead_currentness_unconfirmed'], [rejected, 'lead_quarantined'], [optedOut, 'suppressed']] as const) {
      const res = await get(id)
      assert.equal(res.status, 409, `${code}: ${await res.clone().text()}`)
      const j = await res.json() as { code: string; error: string }
      assert.equal(j.code, code)
      assert.doesNotMatch(j.error, /\bemail/i)
    }
    const noOfferRes = await get(noOffer)
    assert.equal(noOfferRes.status, 422, await noOfferRes.clone().text())
    assert.equal((await noOfferRes.json() as { code: string }).code, 'seller_offer_required')
    setUser({ id: 'A', business_name: '' })
    const unnamed = await get(ready)
    assert.equal(unnamed.status, 422)
    const u = await unnamed.json() as { code: string; fix_href?: string; note?: string }
    assert.deepEqual([u.code, u.fix_href, u.note], ['seller_context_required', '/app/business', undefined])
    asUser('A')
    assert.equal((await get('not-a-lead-id')).status, 404)
    assert.equal(written(), before)
    assert.deepEqual(outbound, [])
  } finally { delete process.env.DAZL_LINKEDIN_DRAFTS }
})
