// #1391: free checks on a published work email, shown as three honest states: "MX found", "Mailbox accepted", "Could not verify".
// A mail-server (MX) record alone is never a checked mailbox; no lookup result can produce "Mailbox accepted"; the checked address is
// only the one the company prints for that buyer (never one sent by the caller, never a guess). DNS is a fixture: nothing here resolves.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store.ts'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { addEnrichment } from '../lib/connectors/store.ts'
import { findWorkEmail, strictPublishedWorkEmailsForLeads } from '../lib/people/work-email.ts'
import { EMAIL_CHECK_STATES, checkPublishedMx, recordedEmailCheck, type MxLookup } from '../lib/people/email-check.ts'

const dnsError = (code: string) => Object.assign(new Error(`queryMx ${code}`), { code })
const MX: Record<string, MxLookup> = {
  served: async () => [{ exchange: 'mx1.mailhost.example', priority: 10 }, { exchange: 'mx2.mailhost.example', priority: 20 }],
  nullMx: async () => [{ exchange: '', priority: 0 }],           // RFC 7505: the domain says it takes no mail
  dotMx: async () => [{ exchange: '.', priority: 0 }],
  empty: async () => [],
  noRecord: async () => { throw dnsError('ENODATA') },
  noDomain: async () => { throw dnsError('ENOTFOUND') },
  timeout: async () => { throw dnsError('ETIMEOUT') },
  refused: async () => { throw dnsError('EREFUSED') },
  broken: async () => { throw new Error('resolver crashed') },
}

test('#1391 there are exactly three states', () => {
  assert.deepEqual([...EMAIL_CHECK_STATES], ['mx_found', 'mailbox_accepted', 'could_not_verify'])
})

test('#1391 MX fixtures: a mail server is "MX found"; every other answer is "Could not verify"; none is "Mailbox accepted"', async () => {
  const at = 1_800_000_000
  const got: Record<string, string> = {}
  for (const [name, lookup] of Object.entries(MX)) {
    const asked: string[] = []
    const c = await checkPublishedMx('Dana.Reyes@Northquay-Supply.example', async d => { asked.push(d); return lookup(d) }, at)
    assert.deepEqual(asked, ['northquay-supply.example'], `${name}: one lookup, of the address's own domain`)
    assert.notEqual(c.state, 'mailbox_accepted', `${name}: a DNS answer never accepts a mailbox`)
    assert.equal(c.checked_at, at)
    assert.doesNotMatch(`${c.label} ${c.note}`, /verif(?:ied|y)\b(?<!Could not verify)|deliverable|valid\b/i, `${name}: ${c.label} ${c.note}`)
    assert.doesNotMatch(`${c.label} ${c.note}`, /[A-Z]{3,}_|_[a-z]|ENO|ETIME/, `${name}: no internal code in the words`)
    got[name] = c.state
  }
  assert.deepEqual(got, { served: 'mx_found', nullMx: 'could_not_verify', dotMx: 'could_not_verify', empty: 'could_not_verify', noRecord: 'could_not_verify',
    noDomain: 'could_not_verify', timeout: 'could_not_verify', refused: 'could_not_verify', broken: 'could_not_verify' })
  const found = await checkPublishedMx('dana.reyes@northquay-supply.example', MX.served, at)
  assert.deepEqual([found.label, found.note], ['MX found', 'The domain has a mail server. The mailbox itself was not checked.'])
  const failed = await checkPublishedMx('dana.reyes@northquay-supply.example', MX.timeout, at)
  assert.equal(failed.label, 'Could not verify')
  assert.notEqual(failed.note, (await checkPublishedMx('dana.reyes@northquay-supply.example', MX.noDomain, at)).note, 'a lookup that did not finish is not said to be a missing domain')
})

test('#1391 an address on a domain that can never take mail is not looked up at all', async () => {
  for (const address of ['dana@localhost', 'dana@10.0.0.7', 'dana@intranet.local', 'not-an-address', '']) {
    let asked = 0
    const c = await checkPublishedMx(address, async () => { asked++; return MX.served('') }, 1)
    assert.equal(asked, 0, address); assert.equal(c.state, 'could_not_verify', address)
  }
})

test('#1391 recorded checks: only a recorded mailbox acceptance of this exact address is "Mailbox accepted"', () => {
  const a = 'dana.reyes@northquay-supply.example'
  const row = (value: string, at = 100) => ({ kind: 'deliverability', value, retrieved_at: at })
  assert.equal(recordedEmailCheck(a, []), null, 'nothing recorded: no state is shown')
  assert.equal(recordedEmailCheck(a, [row(`${a}|mx_found`)])?.state, 'mx_found')
  assert.equal(recordedEmailCheck(a, [row('@northquay-supply.example|mx_found')])?.state, 'mx_found')
  assert.equal(recordedEmailCheck(a, [row(`${a}|accepted`)])?.state, 'mailbox_accepted')
  assert.equal(recordedEmailCheck(a, [row(`${a}|accepted`)])?.label, 'Mailbox accepted')
  for (const v of ['catch_all', 'no_mx', 'rejected']) assert.equal(recordedEmailCheck(a, [row(`${a}|${v}`)])?.state, 'could_not_verify', v)
  // a domain-level row, another person's acceptance, or an unknown word never accepts this mailbox
  assert.notEqual(recordedEmailCheck(a, [row('@northquay-supply.example|accepted')])?.state, 'mailbox_accepted')
  assert.equal(recordedEmailCheck(a, [row('sam.okoro@northquay-supply.example|accepted')]), null)
  assert.equal(recordedEmailCheck(a, [row(`${a}|verified`)]), null)
  assert.equal(recordedEmailCheck(a, [row(`${a}|accepted`, 100), row('@northquay-supply.example|mx_found', 200)])?.state, 'mailbox_accepted', 'a later positive routing result does not replace exact acceptance')
  assert.equal(recordedEmailCheck(a, [row(`${a}|accepted`, 100), row(`${a}|rejected`, 200)])?.state, 'could_not_verify', 'a later refusal does')
})

// One published address on a company's own site, filed under its buyer by the crawl (the same path as test/work-email-published-real-1036).
const PROSE = '<p>Northquay Supply is a family-run marine hardware distributor. We stock fittings, rope and safety gear for working boats and the yards that service them, and we deliver along the coast every weekday.</p>'
const card = (name: string, email: string, role: string) => `<div class="team-member__container" data-search-string="${name} ${email}"><a class="team-member__link" href="/people/${name.toLowerCase().replace(/ /g, '-')}"><span class="team-member__name">${name}</span><span class="team-member__role">${role}</span></a></div>`
const html = (b: string) => `<html><body>${b}</body></html>`
const HOST = 'northquaysupply.com'
const PAGES: Record<string, string> = {
  '/robots.txt': 'User-agent: *\nAllow: /',
  '/': html(`${PROSE}<p>Northquay Supply, 4 Example Wharf</p><a href="/team">Our Team</a><a href="/contact">Contact</a>`),
  '/team': html(`${PROSE}<div class="team-grid__wrapper">${card('Dana Reyes', `dana@${HOST}`, 'Owner')}${card('Sam Okoro', `sam@${HOST}`, 'Warehouse Lead')}</div>`),
  '/contact': html(`${PROSE}<a href="mailto:hello@${HOST}">hello</a>`),
}
const ICP = { summary: 'marine hardware distributors', who: ['Owner'], where: ['Portland, ME'], signals: [] }
const LEAD = 'c'.repeat(24), TARGET = 'Dana Reyes|Owner', NOW = 1_794_000_000
async function seed() {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  const job = createJob(db, 'T', { business_name: 'Seller', industry: 'software', location: 'Portland, ME' })
  db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify(ICP), job)
  db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(LEAD, job, 'Northquay Supply', null, 'Marine hardware distributor', `https://${HOST}/`, 'Northquay Supply is a family-run marine hardware distributor', 90, 80)
  const get: Get = async url => { const p = PAGES[new URL(url).pathname]; return p !== undefined ? { status: 200, body: p, finalUrl: url } : { status: 404, body: '', finalUrl: url } }
  await crawlJob(db, 'T', job, { get, gapMs: 0, env: {}, now: Date.parse('2026-11-13T12:00:00Z') })
  return db
}

test('#1391 Find work email without a check is unchanged: same row, no lookup, no state', async () => {
  const db = await seed()
  let asked = 0
  const r = await findWorkEmail(db, 'T', LEAD, TARGET, { now: NOW, mxLookup: async () => { asked++; return [] } })
  assert.equal(r.status, 'published', JSON.stringify(r))
  assert.deepEqual((r as { row: unknown }).row, { target: TARGET, status: 'published', provider: 'site', address: `dana@${HOST}`, source_url: `https://${HOST}/team`,
    checked_at: null, updated_at: NOW, detail: 'printed on the company website' })
  assert.equal(asked, 0)
  assert.deepEqual(strictPublishedWorkEmailsForLeads(db, 'T', [LEAD], NOW)[LEAD], [(r as { row: unknown }).row])
})

test('#1391 a requested check looks up only the published address\'s domain and reports MX found, never accepted; nothing is stored', async () => {
  const db = await seed()
  const before = db.prepare('SELECT count(*) AS n FROM lead_enrichments').get() as { n: number }
  const asked: string[] = []
  const r = await findWorkEmail(db, 'T', LEAD, TARGET, { now: NOW, check: true, mxLookup: async d => { asked.push(d); return MX.served(d) } })
  assert.equal(r.status, 'published')
  const row = (r as { row: { address: string; email_check?: unknown } }).row
  assert.deepEqual(asked, [HOST])
  assert.deepEqual(row.email_check, { state: 'mx_found', label: 'MX found', note: 'The domain has a mail server. The mailbox itself was not checked.', checked_at: NOW })
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM lead_enrichments').get(), before, 'the check writes nothing')
  const failed = await findWorkEmail(db, 'T', LEAD, TARGET, { now: NOW, check: true, mxLookup: MX.timeout })
  assert.equal((failed as { row: { status: string; address: string; email_check: { state: string } } }).row.email_check.state, 'could_not_verify')
  assert.equal((failed as { row: { status: string; address: string } }).row.address, `dana@${HOST}`, 'a failed check never removes the published address')
})

test('#1391 no check runs for another tenant, for a person with no published address, or for an address the caller names', async () => {
  const db = await seed()
  let asked = 0
  const mxLookup: MxLookup = async d => { asked++; return MX.served(d) }
  assert.equal((await findWorkEmail(db, 'OTHER', LEAD, TARGET, { now: NOW, check: true, mxLookup })).status, 'lead_not_found')
  assert.equal((await findWorkEmail(db, 'T', LEAD, 'Sam Okoro|Warehouse Lead', { now: NOW, check: true, mxLookup })).status, 'not_eligible')
  assert.equal((await findWorkEmail(db, 'T', LEAD, `ceo@${HOST}`, { now: NOW, check: true, mxLookup })).status, 'not_eligible')
  assert.equal(asked, 0)
})

test('#1391 a check already recorded for this lead and address is shown with the published row; another tenant\'s record is not', async () => {
  const db = await seed()
  const rec = (tenant: string, value: string) => addEnrichment(db, tenant, LEAD, { connector: 'mailbox-check', kind: 'deliverability', value, label: null, confidence: null, source_url: `https://${HOST}/team`, source_date: '2026-11-13', retrieved_at: NOW - 50 })
  rec('OTHER', `dana@${HOST}|accepted`)
  assert.equal((strictPublishedWorkEmailsForLeads(db, 'T', [LEAD], NOW)[LEAD][0] as { email_check?: unknown }).email_check, undefined)
  db.prepare('DELETE FROM lead_enrichments WHERE tenant_id = ?').run('OTHER')
  rec('T', `@${HOST}|mx_found`)
  assert.deepEqual((strictPublishedWorkEmailsForLeads(db, 'T', [LEAD], NOW)[LEAD][0] as { email_check?: { state: string; checked_at: number } }).email_check?.state, 'mx_found')
  rec('T', `dana@${HOST}|accepted`)
  const shown = (strictPublishedWorkEmailsForLeads(db, 'T', [LEAD], NOW)[LEAD][0] as { email_check?: { state: string; label: string; checked_at: number } }).email_check
  assert.deepEqual([shown?.state, shown?.label, shown?.checked_at], ['mailbox_accepted', 'Mailbox accepted', NOW - 50])
  const again = await findWorkEmail(db, 'T', LEAD, TARGET, { now: NOW, check: true, mxLookup: MX.served })
  assert.equal((again as { row: { email_check: { state: string } } }).row.email_check.state, 'mailbox_accepted', 'a mail-server lookup does not replace a recorded mailbox answer')
})

test('#1391 the panel offers the check on a published address and prints the state words it is given', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'app', 'app', 'leads', 'work-email.tsx'), 'utf8')
  assert.match(src, /data-testid="work-email-check"/)
  assert.match(src, /check: true/)
  assert.match(src, /email_check\.label/)
  assert.doesNotMatch(src, />\s*verified\s*</i)
})
