// #1402: one missing field of a saved lead is looked up again on its own (lib/discover/rerun-field.ts): the free read of the
// company's own website, for that lead only. Only the field asked for changes; nothing is charged; nothing is guessed.
import test from 'node:test'
import { Resolver } from 'node:dns/promises'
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
import { sqliteDb } from '../lib/db/client.ts'
import { recordFeedback } from '../lib/scan/feedback.ts'
import { COMPANY_INBOX_LABEL, discoverContact } from '../lib/discover/card.ts'
import { FREE_LOOKUP, LOOKUP_ACTION, NEEDS_SEARCH, NEEDS_WEBSITE, NOT_SHOWN, lookupMessage, missingFieldOffers } from '../lib/discover/missing-field.ts'
import { ALREADY_RUNNING, ON_YOUR_LISTS, rerunFieldOffers, rerunLeadField } from '../lib/discover/rerun-field.ts'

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
  // down: the website does not answer. wait: every read waits for this promise (a slow site).
  const net: { down: boolean; wait: Promise<void> | null } = { down: false, wait: null }
  const get: Get = async raw => {
    reads.push(raw)
    if (net.wait) await net.wait
    if (net.down) return null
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
  const run = (tenant: string, id: string, field: 'website' | 'person' | 'email', signal?: AbortSignal) => rerunLeadField(db, tenant, id, field, { get, gapMs: 0, env: {}, ...(signal ? { signal } : {}) })
  // Every row of every table, byte for byte (the lookup's own claim and the rate-limit counters aside).
  const everything = () => JSON.stringify((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('app_leases', 'rate_limits') ORDER BY name").pluck().all() as string[])
    .map(t => [t, db.prepare(`SELECT * FROM "${t}"`).all()]))
  const enrich = (id: string, connector: string, kind: string, value: string, source_url: string, label: string | null = null) =>
    db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at) VALUES (?, ?, 'owner', ?, ?, ?, ?, NULL, ?, '2026-12-01', 1)")
      .run(`${id}:${connector}:${kind}:${value}`.slice(0, 80), id, connector, kind, value, label, source_url)
  const snapshot = (id: string) => JSON.stringify({
    lead: db.prepare('SELECT * FROM leads WHERE id = ?').get(id),
    jobs: db.prepare('SELECT id, status, attempts, spend_cap_usd, spend_cap_reserved_usd, spend_cap_refusals FROM scan_jobs ORDER BY id').all(),
    spend: db.prepare('SELECT * FROM scan_spend_calls').all(), pools: db.prepare('SELECT * FROM tenant_spend_pools').all(),
    mail: db.prepare('SELECT count(*) AS n FROM outreach_messages').get(),
  })
  const rows = (tenant: string, id: string) => enrichmentsForLeads(db, tenant, [id])[id] ?? []
  const card = (tenant: string, id: string) => ({ ...(db.prepare('SELECT * FROM leads WHERE id = ?').get(id) as { source_kind: string; name: string | null; company_domain: string | null }), enrichments: rows(tenant, id) })
  return { db, reads, net, lead, run, snapshot, rows, card, everything, enrich }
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

test('#1402 and #1980 the email lookup stores the published email and separate routing, on the same search at no cost', async t => {
  const w = world()
  t.after(() => w.db.close())
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }])
  const { id, job } = w.lead('owner')
  w.db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at) VALUES ('e1', ?, 'owner', 'discover', 'qualification', 'MATCH 90/100: a clinic', 'Qualified against your customer profile', NULL, ?, '2026-12-01', 1)").run(id, origin + '/news')
  const before = w.snapshot(id), had = w.rows('owner', id)
  const r = await w.run('owner', id, 'email')
  assert.deepEqual(r, { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: inbox, source_url: origin + '/contact' })
  assert.equal(w.snapshot(id), before, 'the lead row, every search, its spending and the outbox are byte-identical')
  const now = w.rows('owner', id)
  const added = now.filter(row => !had.some(h => h.connector === row.connector && h.kind === row.kind && h.value === row.value))
  assert.deepEqual(added.filter(row => row.connector === 'discover').map(row => [row.kind, row.value, row.label, row.source_url]), [['email', inbox, COMPANY_INBOX_LABEL, origin + '/contact']])
  assert.deepEqual(added.filter(row => row.kind === 'deliverability').map(row => [row.value, row.source_url]), [[`@${host}|mx_found`, origin + '/contact']])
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
  const held: Record<string, string | number | null>[] = [{ review_reason: 'source_review_required' }, { quarantined_at: 1 }]
  for (const set of held) {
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
  assert.match(lookupMessage('person', 'unreadable', null), /could not be read just now\. Nothing was changed or charged\./)
  for (const said of [FREE_LOOKUP, NEEDS_SEARCH, NEEDS_WEBSITE, NOT_SHOWN, ON_YOUR_LISTS, lookupMessage('email', 'nothing_new', null)]) assert.doesNotMatch(said, /[a-z]_[a-z]/, 'no internal code is shown to a person')
})

// Review of PR #2385: the website read withdraws a lead's stored contact rows before it fetches anything. A lookup must never do that.
const OLD_INBOX = 'office@' + host, OLD_PHONE = '+1 416 555 0199'
function withContacts(w: ReturnType<typeof world>, named: boolean) {
  const { id, job } = w.lead('owner')
  w.enrich(id, 'sitecrawl', 'company_route', OLD_INBOX, origin + '/about')
  w.enrich(id, 'sitecrawl', 'company_phone', OLD_PHONE, origin + '/about', 'Company main line')
  w.enrich(id, 'sitecrawl', 'phone', OLD_PHONE, origin + '/about')
  w.enrich(id, 'sitecrawl', 'contact', 'Front desk', origin + '/about')
  w.enrich(id, 'discover', 'qualification', 'MATCH 90/100: a clinic', origin + '/news', 'Qualified against your customer profile')
  if (named) {
    w.enrich(id, 'sitecrawl', 'person', 'Dana Ruiz, Owner', origin + '/about')
    w.enrich(id, 'sitecrawl', 'email', 'reception@' + host, origin + '/about')
    w.enrich(id, 'discover', 'person', 'Dana Ruiz, Owner', origin + '/about')
  } else w.enrich(id, 'discover', 'email', OLD_INBOX, origin + '/about', COMPANY_INBOX_LABEL)
  return { id, job }
}
const TEAM = (address: string) => '<p>' + prose + '</p><article><h2>Dana Ruiz</h2><p>Owner</p><a href="mailto:' + address + '">' + address + '</a></article>'

// Owner ruling (#2251): a mailbox the site prints for two or more named staff and in its footer is the company's shared mailbox.
test('#1402 an email lookup on a lead whose person shares the site\'s staff mailbox stores it as the company inbox, never as theirs', async () => {
  const shared = 'danaruiz@' + host
  const mail = '<a href="mailto:' + shared + '">' + shared + '</a>'
  const w = world('<p>' + prose + '</p>', '<p>' + prose + '</p><article><h2>Dana Ruiz</h2><p>Owner</p>' + mail + '</article>' +
    '<article><h2>Sam Ortiz</h2><p>Office manager</p>' + mail + '</article><footer><p>Forest Care</p>' + mail + '</footer>')
  const { id, job } = w.lead('owner')
  w.enrich(id, 'discover', 'person', 'Dana Ruiz, Owner', origin + '/team')
  assert.deepEqual(await w.run('owner', id, 'email'), { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: shared, source_url: origin + '/team' })
  assert.deepEqual(w.rows('owner', id).filter(row => row.connector === 'discover' && row.kind === 'email').map(row => [row.value, row.label]),
    [[shared, COMPANY_INBOX_LABEL]], 'the address is stored once, as the company inbox')
  const contact = discoverContact(w.card('owner', id))
  assert.equal(contact?.person?.name, 'Dana Ruiz')
  assert.equal(contact?.companyInbox, true)
})

test('#1402 a person lookup on a lead whose only contact is the company inbox leaves the inbox, the phone and every other row byte-identical', async () => {
  // the website prints no person: nothing at all changes
  const quiet = world()
  const a = withContacts(quiet, false)
  let before = quiet.everything()
  assert.equal((await quiet.run('owner', a.id, 'person')).status, 'nothing_new')
  assert.ok(quiet.reads.length > 0, 'the website was read')
  assert.equal(quiet.everything(), before)
  assert.equal(discoverContact(quiet.card('owner', a.id))?.email?.address, OLD_INBOX, 'the inbox is still the contact')
  // the website names a person: exactly one row is added, nothing else moves
  const w = world(undefined, TEAM('dana.ruiz@' + host))
  const b = withContacts(w, false)
  before = w.everything()
  const had = w.db.prepare('SELECT * FROM lead_enrichments ORDER BY id').all()
  assert.deepEqual(await w.run('owner', b.id, 'person'), { status: 'found', field: 'person', job_id: b.job, cost_usd: 0, value: 'Dana Ruiz, Owner', source_url: origin + '/team' })
  const now = w.db.prepare('SELECT * FROM lead_enrichments ORDER BY id').all() as { id: string; connector: string; kind: string; value: string }[]
  const added = now.filter(r => !had.some(h => (h as { id: string }).id === r.id))
  assert.deepEqual(added.map(r => [r.connector, r.kind, r.value]), [['discover', 'person', 'Dana Ruiz, Owner']])
  assert.deepEqual(now.filter(r => !added.includes(r)), had, 'every row that was there is byte-identical')
  w.db.prepare('DELETE FROM lead_enrichments WHERE id = ?').run(added[0].id)
  assert.equal(w.everything(), before, 'and no other table changed')
})

test('#1402 an email lookup on a lead with a named person and a phone adds only that person\'s address', async () => {
  const address = 'dana.ruiz@' + host
  const w = world(undefined, TEAM(address))
  const { id, job } = withContacts(w, true)
  const before = w.everything(), had = w.db.prepare('SELECT * FROM lead_enrichments ORDER BY id').all()
  assert.deepEqual(await w.run('owner', id, 'email'), { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: address, source_url: origin + '/team' })
  const now = w.db.prepare('SELECT * FROM lead_enrichments ORDER BY id').all() as { id: string; connector: string; kind: string; value: string }[]
  const added = now.filter(r => !had.some(h => (h as { id: string }).id === r.id))
  assert.deepEqual(added.map(r => [r.connector, r.kind, r.value]).sort(), [['discover', 'email', address], ['discover', 'email', inbox]].sort(), 'the published addresses, and nothing else')
  assert.deepEqual(now.filter(r => !added.includes(r)), had)
  for (const r of added) w.db.prepare('DELETE FROM lead_enrichments WHERE id = ?').run(r.id)
  assert.equal(w.everything(), before)
})

test('#1402 a website that does not answer, and one that times out, change nothing and say the site could not be read', async () => {
  for (const named of [false, true]) for (const failure of ['down', 'timeout'] as const) {
    const w = world(undefined, TEAM('dana.ruiz@' + host))
    const { id, job } = withContacts(w, named)
    const before = w.everything()
    const stop = new AbortController()
    if (failure === 'down') w.net.down = true
    else { let n = 0; w.net.wait = { then: (go: () => void) => { if (++n === 2) stop.abort(); go() } } as unknown as Promise<void> }
    const field = named ? 'email' : 'person'
    assert.deepEqual(await w.run('owner', id, field, stop.signal), { status: 'unreadable', field, job_id: job, cost_usd: 0, value: null, source_url: null }, `${failure} ${field}`)
    assert.equal(w.everything(), before, `${failure} ${field}: every row of every table is byte-identical`)
  }
})

test('#1402 one lookup of a lead at a time: a second click while the first is reading is told so and reads nothing', async () => {
  const w = world()
  const { id, job } = w.lead('owner')
  let open!: () => void
  w.net.wait = new Promise<void>(r => { open = r })
  const first = w.run('owner', id, 'email')
  while (w.reads.length === 0) await new Promise(r => setImmediate(r))
  const reads = w.reads.length, during = w.everything()
  // app_leases is registered as holding no tenant data (lib/tenant/scope.ts): the claim's name carries neither id.
  const names = w.db.prepare('SELECT name FROM app_leases').pluck().all() as string[]
  assert.equal(names.length, 1)
  assert.match(names[0], /^lead-field:[0-9a-f]{64}$/)
  assert.ok(!names[0].includes('owner') && !names[0].includes(id), 'neither the workspace nor the lead is named')
  assert.deepEqual(await w.run('owner', id, 'email'), { status: 'already_running', says: ALREADY_RUNNING })
  assert.deepEqual(await w.run('owner', id, 'person'), { status: 'already_running', says: ALREADY_RUNNING }, 'whichever field is asked for')
  assert.equal(w.reads.length, reads, 'the second click read nothing')
  assert.equal(w.everything(), during)
  const other = w.lead('owner')
  w.net.wait = null
  assert.notEqual((await w.run('owner', other.id, 'person')).status, 'already_running', 'another lead is not held up')
  open()
  assert.deepEqual(await first, { status: 'found', field: 'email', job_id: job, cost_usd: 0, value: inbox, source_url: origin + '/contact' })
  assert.equal(w.db.prepare('SELECT count(*) FROM app_leases').pluck().get(), 0, 'the claim is given back')
  assert.equal((await w.run('owner', id, 'person')).status, 'nothing_new', 'and the lead can be looked up again')
})

test('#1402 a wrong-timing rejection holds a saved lead by the search\'s own rule: its date counts only when its proof is stored', async () => {
  const w = world()
  const earlier = w.lead('owner', { event_date: '2026-12-01', event_date_proof: 'page_bound' })
  await recordFeedback(sqliteDb(w.db), 'owner', earlier.id, { verdict: 'reject', reason: 'wrong_timing', actorId: 'owner' })
  // a later day with no proof of the date is not a later event: held, as the search holds an undated one
  const unproven = w.lead('owner', { event_date: '2026-12-10', event_date_proof: null })
  assert.deepEqual(await w.run('owner', unproven.id, 'email'), { status: 'not_offered', says: ON_YOUR_LISTS })
  assert.deepEqual(w.reads, [])
  const proven = w.lead('owner', { event_date: '2026-12-10', event_date_proof: 'page_bound' })
  assert.equal((await w.run('owner', proven.id, 'email')).status, 'found', 'a proven later day passes, as in a search')
})
