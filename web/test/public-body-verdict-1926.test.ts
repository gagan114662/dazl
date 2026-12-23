import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { discoverPublicBodyHeld, discoverState } from '../lib/discover/card.ts'
import { discoverJobCounts } from '../lib/discover/state-db.ts'
import { heldState } from '../lib/lead-state.ts'
import { homeHoldBatch } from '../lib/outreach/lead-hold.ts'
import { createDraft, OutreachError, saveSettings } from '../lib/outreach/service.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { listLeads } from '../lib/scan/store.ts'

// #1926, lead decision of 2026-12-23: the research verdict decides whether a public body is a buyer. A discovery lead whose name shows
// a public body gets a draft when the qualify step graded it MATCH 80 or more, or when the search asks for that kind of body. One that
// is still refused is not Ready on its card, in the counts or on Home, so nothing offers a draft the draft step then refuses.

const tenant = 'public-body-fixture'
const scan = 'd'.repeat(24)
const day = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
const BODY = 'body', FIRM = 'firm'

function fixture(t: { after(fn: () => void): void }, search: { query: string; offer?: string | null; seller?: string }, body = 'Town of Exampleton') {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, offer, status, seller)
    VALUES (?, ?, 'Workspace', 'services', '-', ?, ?, 'running', ?)`).run(scan, tenant, search.query, search.offer ?? null, search.seller ?? 'Commercial fit-outs')
  for (const [id, company, domain] of [[BODY, body, 'exampleton.example'], [FIRM, 'Example Workshops Ltd', 'workshops.example']] as const) {
    db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, event_date,
        event_date_proof, date_status, source_kind, score, confidence, fit, intent, why)
      VALUES (?, ?, 'Sam Example', ?, ?, 'Opening a new community site', ?, 'Opening a new community site', ?, 'page_bound', 'unverified',
        'discover', 85, 85, 4, 4, 'Opening a new site that needs a commercial fit-out this quarter.')`)
      .run(id, scan, company, domain, `https://${domain}/news`, day)
    const enrich = (kind: string, value: string) => addEnrichment(db, tenant, id, {
      connector: 'discover', kind, value, label: kind === 'email' ? 'email verified on source page' : null, confidence: null,
      source_url: `https://${domain}/team`, source_date: day, retrieved_at: 1,
    })
    enrich('person', 'Sam Example, Facilities Manager')
    enrich('email', `sam.example@${domain}`)
  }
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(scan)
  saveSettings(db, tenant, { sender_name: 'Pat Example', postal_address: '100 Example Road, Exampletown EX 00000' })
  return db
}
const grade = (db: Database.Database, id: string, value: string) => addEnrichment(db, tenant, id, {
  connector: 'discover', kind: 'qualification', value, label: 'Qualified against your customer profile', confidence: null,
  source_url: 'https://exampleton.example/about', source_date: day, retrieved_at: 2,
})
// The Leads page card: the stored row and its facts, with the hold the Leads route adds from the lead's own search.
function card(db: Database.Database, id: string) {
  const row = (listLeads(db, tenant, scan, 20, true) as (Parameters<typeof leadCardSummary>[0] & { id: string; company: string; company_domain: string | null; source_kind: string })[]).find(r => r.id === id)
  assert.ok(row)
  const search = db.prepare('SELECT query, offer, seller FROM scan_jobs WHERE id = ?').get(scan) as { query: string; offer: string | null; seller: string | null }
  const lead = { ...row, enrichments: enrichmentsForLeads(db, tenant, [id])[id] ?? [] }
  return { ...lead, public_body_held: discoverPublicBodyHeld(lead, search) }
}
async function seen(db: Database.Database, id: string) {
  const c = card(db, id)
  const home = await homeHoldBatch(db, tenant, [id], new Date())
  const l = home.byId.get(id)
  assert.ok(l)
  return { state: discoverState(c), held: heldState(c)?.state ?? null, approve: leadCardSummary(c).approve.ok, home: home.why(l), counts: await discoverJobCounts(sqliteDb(db), tenant, scan) }
}
const drafts = (db: Database.Database, id: string): string => {
  try { createDraft(db, tenant, id, 'Workspace', { manual: true }); return 'drafted' } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
}

test('a public body the search did not ask for and the qualify step did not grade MATCH 80 is not Ready anywhere, and gets no draft', async t => {
  const db = fixture(t, { query: 'Companies opening another site' })
  const body = await seen(db, BODY)
  assert.equal(body.state, 'research')
  assert.equal(body.held, 'research')
  assert.equal(body.approve, false)
  assert.notEqual(body.home, null)
  assert.equal(body.counts?.research, 1)
  assert.equal(body.counts?.ready_email, 1)
  assert.equal(drafts(db, BODY), 'public_sector_non_buyer')
  // The private company in the same search is unchanged.
  const firm = await seen(db, FIRM)
  assert.equal(firm.state, 'ready_email')
  assert.equal(firm.home, null)
  assert.equal(drafts(db, FIRM), 'drafted')
})

test('a public body graded MATCH 80 or more is Ready and gets a draft; one graded below 80 stays held', async t => {
  for (const [value, ready] of [['MATCH 85/100: Runs community sites that it fits out itself.', true], ['MATCH 70/100: Runs community sites.', false]] as const) {
    const db = fixture(t, { query: 'Companies opening another site' })
    grade(db, BODY, value)
    const body = await seen(db, BODY)
    assert.equal(body.state, ready ? 'ready_email' : 'research', value)
    assert.equal(body.approve, ready, value)
    assert.equal(body.home === null, ready, value)
    assert.equal(body.counts?.ready_email, ready ? 2 : 1, value)
    assert.equal(drafts(db, BODY), ready ? 'drafted' : 'public_sector_non_buyer', value)
  }
})

test('a request or an offer that asks for that kind of public body makes it Ready and draftable; one that excludes it does not', async t => {
  const cases: [string, { query: string; offer?: string }, boolean, string?][] = [
    ['request names its kind', { query: 'Towns and private companies opening a new site' }, true],
    ['request names municipalities', { query: 'Municipalities opening a new community site' }, true],
    ['request asks for the public sector', { query: 'Public sector organizations opening a new site' }, true],
    ['offer names its kind', { query: 'Organizations opening a new site', offer: 'Fit-outs for towns and cities' }, true],
    ['request excludes its kind', { query: 'Companies opening a new site, not towns' }, false],
    ['request excludes its kind after naming it', { query: 'Companies opening a new site. Towns are excluded' }, false],
    ['request names another kind', { query: 'Hospitals opening a new site' }, false],
    ['request uses the kind as a place', { query: 'Software companies in the city opening a new site' }, false, 'City of Exampleton'],
    ['request uses the kind as a describing word', { query: 'Small town businesses opening a new site' }, false],
    ['request names the kind as where buyers are', { query: 'Shops in towns across the county opening a new site' }, false],
  ]
  for (const [name, search, ready, company] of cases) {
    const db = fixture(t, search, company)
    const body = await seen(db, BODY)
    assert.equal(body.state, ready ? 'ready_email' : 'research', name)
    assert.equal(body.counts?.ready_email, ready ? 2 : 1, name)
    assert.equal(body.home === null, ready, name)
    assert.equal(drafts(db, BODY), ready ? 'drafted' : 'public_sector_non_buyer', name)
  }
})
