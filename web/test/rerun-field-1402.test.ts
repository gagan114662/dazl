// #1402: one missing field of a saved lead is looked up again on its own (lib/discover/rerun-field.ts): the free read of the
// company's own website, for that lead only. Only the field asked for changes; nothing is charged; nothing is guessed.
import test from 'node:test'
import { register } from 'node:module'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import type { Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { saveMemory } from '../lib/memory.ts'
import { COMPANY_INBOX_LABEL, discoverContact } from '../lib/discover/card.ts'
import { FREE_LOOKUP, LOOKUP_ACTION, NEEDS_SEARCH, NEEDS_WEBSITE, NOT_SHOWN, lookupMessage, missingFieldOffers } from '../lib/discover/missing-field.ts'
import { ON_YOUR_LISTS, rerunFieldOffers, rerunLeadField } from '../lib/discover/rerun-field.ts'

register('./helpers/tsx-loader.mjs', import.meta.url)
const { default: MissingFieldLookups } = await import('../app/app/leads/missing-field.tsx')

const host = 'forestcare.example', origin = 'https://' + host
const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
const inbox = 'hello@' + host
const ld = (v: unknown) => '<script type="application/ld+json">' + JSON.stringify(v) + '</script>'
const office = ld({ '@type': 'MedicalBusiness', url: origin + '/', telephone: '+1 416 555 0123' })

function world(contactPage = '<p>' + prose + '</p>' + office + '<p>' + inbox + '</p>', team = '') {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const reads: string[] = []
  const get: Get = async raw => {
    reads.push(raw)
    const u = new URL(raw)
    if (u.hostname !== host) return { status: 404, body: '', finalUrl: raw }
    const body = u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : u.pathname === '/contact' ? contactPage : u.pathname === '/team' && team ? team : u.pathname === '/' || u.pathname === '/news' ? '<p>' + prose + '</p><a href="/contact">Contact</a>' + (team ? '<a href="/team">Team</a>' : '') : ''
    if (!body) return { status: 404, body: '', finalUrl: raw }
    return { status: 200, body, finalUrl: raw }
  }
  let n = 0
  const lead = (tenant: string, set: Record<string, string | number | null> = {}, status = 'done') => {
    const job = createQueryJob(db, tenant, { query: 'Clinics in London', seller: 'Business software' })
    db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1, icp = ? WHERE id = ?").run(JSON.stringify({ who: ['Owner'], where: ['London'] }), job)
    const id = String(++n).padStart(24, 'a')
    db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,signal,source_url,evidence_excerpt,confidence,score,event_date,date_status) VALUES (?,?,'Forest Care',?,'discover','Accepting new clients',?,?,90,80,'2026-12-01','verified')")
      .run(id, job, host, origin + '/news', prose)
    for (const [k, v] of Object.entries(set)) db.prepare(`UPDATE leads SET ${k} = ? WHERE id = ?`).run(v, id)
    if (status !== 'running') db.prepare('UPDATE scan_jobs SET status = ? WHERE id = ?').run(status, job)
    return { id, job }
  }
  const run = (tenant: string, id: string, field: 'website' | 'person' | 'email') => rerunLeadField(db, tenant, id, field, { get, gapMs: 0, env: {} })
  const snapshot = (id: string) => JSON.stringify({
    lead: db.prepare('SELECT * FROM leads WHERE id = ?').get(id),
    jobs: db.prepare('SELECT id, status, attempts, spend_cap_usd, spend_cap_reserved_usd, spend_cap_refusals FROM scan_jobs ORDER BY id').all(),
    spend: db.prepare('SELECT * FROM scan_spend_calls').all(), pools: db.prepare('SELECT * FROM tenant_spend_pools').all(),
    mail: db.prepare('SELECT count(*) AS n FROM outreach_messages').get(),
  })
  const rows = (tenant: string, id: string) => enrichmentsForLeads(db, tenant, [id])[id] ?? []
  const card = (tenant: string, id: string) => ({ ...(db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as { source_kind: string; name: string | null; company_domain: string | null }), enrichments: rows(tenant, id) })
  return { db, reads, lead, run, snapshot, rows, card }
}

test('#1402 before anything runs, each missing field says what a lookup costs: the website read is free, a missing website is not looked up alone', async () => {
  const w = world()
  const { id, job } = w.lead('owner')
  const offers = await rerunFieldOffers(w.db, 'owner', id)
  assert.equal(offers?.job_id, job)
  assert.deepEqual(offers?.fields.map(f => [f.field, f.missing, f.lookup, f.cost_usd, f.says]), [
    ['website', false, 'none', null, ''], ['person', true, 'free', 0, FREE_LOOKUP], ['email', true, 'free', 0, FREE_LOOKUP]])
  const bare = missingFieldOffers({ source_kind: 'discover', company_domain: null, enrichments: [] })
  assert.deepEqual(bare.map(f => [f.field, f.lookup, f.says]), [['website', 'none', NEEDS_SEARCH], ['person', 'none', NEEDS_WEBSITE], ['email', 'none', NEEDS_WEBSITE]])
  assert.deepEqual(missingFieldOffers({ source_kind: 'discover', company_domain: host, review_reason: 'source_review_required', enrichments: [] }), [])
  assert.equal(await rerunFieldOffers(w.db, 'other', id), null, "another workspace's lead is not found")
  assert.deepEqual(w.reads, [], 'reading the offer reads no website')
})

test('#1402 the email lookup stores only the published email, on the same search, at no cost; asking again reads nothing', async () => {
  const w = world()
  const { id, job } = w.lead('owner')
  w.db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at) VALUES ('e1', ?, 'owner', 'discover', 'qualification', 'MATCH 90/100: a clinic', 'Qualified against your customer profile', NULL, ?, '2026-12-01', 1)").run(id, origin + '/news')
  const before = w.snapshot(id), had = w.rows('owner', id)
  const r = await w.run('owner', id, 'email')
  assert.deepEqual(r, { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: inbox, source_url: origin + '/contact' })
  assert.equal(w.snapshot(id), before, 'the lead row, every search, its spending and the outbox are byte-identical')
  const now = w.rows('owner', id)
  const added = now.filter(row => !had.some(h => h.connector === row.connector && h.kind === row.kind && h.value === row.value))
  assert.deepEqual(added.filter(row => row.connector === 'discover').map(row => [row.kind, row.value, row.label, row.source_url]), [['email', inbox, COMPANY_INBOX_LABEL, origin + '/contact']])
  assert.deepEqual(added.filter(row => ['phone', 'company_phone', 'person'].includes(row.kind)), [], 'the phone line on the same page is not a field that was asked for')
  assert.equal(discoverContact(w.card('owner', id))?.person, null, 'nobody is named by an email lookup')
  assert.ok(w.reads.every(u => new URL(u).hostname === host), "only the company's own website was read")
  assert.equal(w.db.prepare('SELECT count(*) FROM scan_jobs').pluck().get(), 1, 'no new search')
  const reads = w.reads.length, stored = JSON.stringify(now)
  assert.deepEqual(await w.run('owner', id, 'email'), { status: 'already_present', field: 'email', job_id: job, cost_usd: 0, value: inbox, source_url: origin + '/contact' })
  assert.equal(w.reads.length, reads, 'a field that has a value is not read again')
  assert.equal(JSON.stringify(w.rows('owner', id)), stored)
})

test('#1402 a person lookup never takes an address, and a website that prints nothing leaves the field missing', async () => {
  const w = world()
  const { id, job } = w.lead('owner')
  const before = w.snapshot(id)
  assert.deepEqual(await w.run('owner', id, 'person'), { status: 'nothing_new', field: 'person', job_id: job, cost_usd: 0, value: null, source_url: null })
  assert.equal(w.snapshot(id), before)
  assert.deepEqual(w.rows('owner', id).filter(row => ['email', 'company_route', 'phone', 'company_phone', 'person'].includes(row.kind)), [], 'no address, phone or name was stored')
  assert.equal(discoverContact(w.card('owner', id))?.email ?? null, null)
  const silent = world('<p>' + prose + '</p>')
  const quiet = silent.lead('owner')
  assert.equal((await silent.run('owner', quiet.id, 'email')).status, 'nothing_new')
  assert.equal(discoverContact(silent.card('owner', quiet.id))?.email ?? null, null, 'no address is worked out from the website name')
})

test('#1402 refusals read no website and change nothing: another workspace, a running search, review, rejection, no website, the excluded list', async () => {
  const w = world()
  const mine = w.lead('owner')
  assert.deepEqual(await w.run('other', mine.id, 'email'), { status: 'not_found' })
  const running = w.lead('owner', {}, 'running')
  assert.equal((await w.run('owner', running.id, 'email')).status, 'search_running')
  for (const set of [{ review_reason: 'source_review_required' }, { quarantined_at: 1 }]) {
    assert.deepEqual(await w.run('owner', w.lead('owner', set).id, 'email'), { status: 'not_offered', says: NOT_SHOWN })
  }
  const noSite = w.lead('owner', { company_domain: null })
  assert.deepEqual(await w.run('owner', noSite.id, 'email'), { status: 'not_offered', says: NEEDS_WEBSITE })
  assert.deepEqual(await w.run('owner', noSite.id, 'website'), { status: 'not_offered', says: NEEDS_SEARCH })
  assert.deepEqual(await w.run('owner', mine.id, 'website'), { status: 'already_present', field: 'website', job_id: mine.job, cost_usd: 0, value: host, source_url: null })
  assert.deepEqual(await rerunLeadField(w.db, 'owner', mine.id, 'email', {}), { status: 'disabled' }, 'the website read is switched off in this run')
  saveMemory(w.db, 'owner', { exclusions: ['Forest Care'] })
  assert.deepEqual(await w.run('owner', mine.id, 'email'), { status: 'not_offered', says: ON_YOUR_LISTS })
  assert.deepEqual(w.reads, [])
  assert.equal(w.db.prepare('SELECT count(*) FROM lead_enrichments').pluck().get(), 0)
})

test('#1402 a person the website names is stored with the page, without their address; the email lookup then takes only that person\'s printed address', async () => {
  const address = 'dana.ruiz@' + host
  const w = world('<p>' + prose + '</p>', '<p>' + prose + '</p><article><h2>Dana Ruiz</h2><p>Owner</p><a href="mailto:' + address + '">' + address + '</a></article>')
  const { id, job } = w.lead('owner')
  const before = w.snapshot(id)
  assert.deepEqual(await w.run('owner', id, 'person'), { status: 'found', field: 'person', job_id: job, cost_usd: 0, value: 'Dana Ruiz, Owner', source_url: origin + '/team' })
  assert.deepEqual(w.rows('owner', id).filter(row => row.connector === 'discover').map(row => [row.kind, row.value]), [['person', 'Dana Ruiz, Owner']])
  assert.deepEqual(w.rows('owner', id).filter(row => ['email', 'company_route', 'phone', 'company_phone'].includes(row.kind)), [], 'the address beside the name was not asked for')
  assert.deepEqual(await w.run('owner', id, 'email'), { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: address, source_url: origin + '/team' })
  assert.deepEqual(w.rows('owner', id).filter(row => row.connector === 'discover').map(row => row.kind).sort(), ['email', 'person'])
  assert.equal(discoverContact(w.card('owner', id))?.person?.name, 'Dana Ruiz')
  assert.equal(w.snapshot(id), before)
})

test('#1402 the card offers a button only for a field the website can answer, with the cost said beside it, and reports the result in plain words', () => {
  const calls: unknown[][] = []
  const draw = (lead: object, pending = false) => renderToStaticMarkup(createElement(MissingFieldLookups, { lead: { id: 'abc', source_kind: 'discover', enrichments: [], ...lead } as never, pending, lookUp: (...a: unknown[]) => { calls.push(a) } }))
  const html = draw({ company_domain: host })
  assert.ok(html.includes(LOOKUP_ACTION.person) && html.includes(LOOKUP_ACTION.email) && !html.includes(LOOKUP_ACTION.website))
  assert.ok(html.includes(FREE_LOOKUP.replace("'", '&#x27;')), 'the cost is on the card before anything is clicked')
  assert.equal((html.match(/<button type="button"/g) ?? []).length, 2, 'real buttons: reachable by keyboard')
  assert.match(html, /role="group" aria-label="Look up a missing field"/)
  assert.match(draw({ company_domain: host }, true), /<button type="button" disabled=""/)
  assert.equal(draw({ company_domain: null }), '', 'no website: nothing to read, so no button')
  assert.equal(draw({ company_domain: host, review_reason: 'source_review_required' }), '')
  assert.equal(draw({ company_domain: host, source_kind: 'query' }), '')
  const full = [{ connector: 'discover', kind: 'person', value: 'Dana Ruiz, Owner', source_url: origin + '/team' }, { connector: 'discover', kind: 'email', value: inbox, source_url: origin + '/contact', label: COMPANY_INBOX_LABEL }]
  assert.equal(draw({ company_domain: host, enrichments: full }), '', 'nothing missing: nothing offered')
  assert.deepEqual(calls, [], 'drawing the card runs no lookup')
  assert.equal(lookupMessage('email', 'found', inbox), 'Published email found: ' + inbox + '. Nothing was charged.')
  assert.match(lookupMessage('person', 'nothing_new', null), /does not print a named person .* stays empty\. Nothing was charged\./)
  assert.equal(lookupMessage('email', undefined, null), 'Could not confirm the result. Refresh the lead and try again.')
  for (const said of [FREE_LOOKUP, NEEDS_SEARCH, NEEDS_WEBSITE, NOT_SHOWN, ON_YOUR_LISTS, lookupMessage('email', 'nothing_new', null)]) assert.doesNotMatch(said, /[a-z]_[a-z]/, 'no internal code is shown to a person')
})
