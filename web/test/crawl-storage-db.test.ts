import assert from 'node:assert/strict'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { markCompanyFirstBudget } from '../lib/company-first/product-discovery.ts'
import { pgDb, type Db } from '../lib/db/client.ts'
import { qaClaudeOnlyBudget } from '../lib/scan/qa-provider-policy.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const workspace = 'commercial-interiors-buyers'
const otherWorkspace = 'office-supply-buyers'
const company = 'Brindle Ledger'
const host = 'brindleledger.com'
const origin = `https://${host}`
const source = `${origin}/news/warehouse-expansion`
const team = `${origin}/team`
const title = 'Purchasing Director'
const buyer = `Mira Quinn, ${title}`
const address = `mira.quinn@${host}`
const at = Math.floor(Date.parse('2026-11-13T12:00:00Z') / 1000)

async function storedLead(db: Db, tenant: string, lead: string, runBudget: string | null, where: string) {
  const job = await createQueryJob(db, tenant, { query: `Find wholesalers expanding a warehouse in ${where}`,
    icp: JSON.stringify({ where: [where], who: [title] }) }, at)
  assert.ok(await bindPendingScan(db, job, tenant, { live: true, build: null }, at))
  await db.run('UPDATE scan_jobs SET run_budget = ? WHERE id = ?', [runBudget, job])
  await db.run(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, evidence_excerpt, confidence, score)
    VALUES (?, ?, ?, ?, ?, ?, 90, 85)`, [lead, job, company, 'The wholesale warehouse is expanding', source, `${company} is expanding its warehouse in ${where}.`])
  return job
}

function site(where: string): Get {
  const intro = `<p>${company} supplies independent furniture retailers and keeps trade stock at its distribution center. Our staff coordinate wholesale orders, stock transfers, and delivery schedules with local showrooms.</p>`
  const body: Record<string, string> = {
    [`${origin}/robots.txt`]: 'User-agent: *\nAllow: /',
    [`${origin}/`]: `<body>${intro}<p>Our headquarters is at 100 Example Ave, ${where}.</p><a href="/team">Team</a></body>`,
    [team]: `<body>${intro}<article><h2>Mira Quinn</h2><p>${title}</p><a href="mailto:${address}">${address}</a></article></body>`,
    [source]: `<body><h1>${company} expands its warehouse</h1>${intro}</body>`,
  }
  return async url => ({ status: Object.hasOwn(body, url) ? 200 : 404, body: body[url] ?? '', finalUrl: url })
}

bothEngines('#2259: the real crawler stores owned page receipts before publishing a strict buyer', async ({ db, url, schema }) => {
  const lead = 'b'.repeat(24)
  const foreignLead = 'c'.repeat(24)
  const marker = markCompanyFirstBudget(null)
  const job = await storedLead(db, workspace, lead, marker, 'Austin, TX')
  const foreign = await storedLead(db, otherWorkspace, foreignLead, marker, 'Austin, TX')
  const reader = url ? pgDb({ connectionString: url, searchPath: schema }) : db
  const receipt = (url: string) => reader.get<{ fetched_at: number }>(`SELECT fetched_at FROM crawl_pages
    WHERE tenant_id = ? AND scan_job_id = ? AND site = ? AND url = ?`, [workspace, job, host, url])
  try {
    let homeAtTeam: number | undefined
    let foreignReads = 0
    const get = site('Austin, TX 78702')
    await crawlJob(db, workspace, foreign, { get: async url => { foreignReads++; return get(url) }, gapMs: 0 })
    await crawlJob(db, workspace, job, { get: async url => {
      if (url === team) homeAtTeam = (await receipt(`${origin}/`))?.fetched_at
      return get(url)
    }, gapMs: 0, now: at * 1000 })
    assert.equal(foreignReads, 0)
    assert.equal(homeAtTeam, at, 'the saved homepage receipt precedes the team fetch')
    assert.deepEqual(await receipt(team), { fetched_at: at })
    const contacts = await reader.all<{ kind: string; value: string; source_url: string; retrieved_at: number }>(`SELECT kind, value, source_url, retrieved_at
      FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND kind IN ('person','email') ORDER BY kind`, [workspace, lead])
    assert.deepEqual(contacts, [
      { kind: 'email', value: address, source_url: team, retrieved_at: at },
      { kind: 'person', value: buyer, source_url: team, retrieved_at: at },
    ])
    assert.deepEqual(await reader.all('SELECT url FROM crawl_pages WHERE scan_job_id = ?', [foreign]), [])
    assert.deepEqual(await reader.all('SELECT kind FROM lead_enrichments WHERE lead_id = ?', [foreignLead]), [])
    assert.deepEqual(await reader.all('SELECT address FROM email_candidates WHERE lead_id = ?', [lead]), [])
  } finally { if (reader !== db) await reader.close() }
})

bothEngines('#2259: an ordinary crawl does not attach a globally unsubscribed printed address', async ({ db }) => {
  const lead = 'd'.repeat(24)
  const job = await storedLead(db, workspace, lead, null, 'Austin, TX')
  await db.run('INSERT INTO suppressions (tenant_id, email, reason) VALUES (?, ?, ?)', [otherWorkspace, address, 'unsubscribe'])
  await crawlJob(db, workspace, job, { get: site('Austin, TX 78702'), gapMs: 0, now: at * 1000 })
  assert.deepEqual(await db.get('SELECT person, tier, source_url FROM email_candidates WHERE tenant_id = ? AND lead_id = ? AND address = ?',
    [workspace, lead, address]), { person: buyer, tier: 'published', source_url: team })
  assert.equal(await db.get("SELECT value FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND kind = 'email' AND value = ?",
    [workspace, lead, address]), undefined)
})

bothEngines('#2259: a regional display crawl withdraws literal public proof when a refresh is aborted', async ({ db }) => {
  const lead = 'e'.repeat(24)
  const where = 'Toronto, ON'
  const job = await storedLead(db, workspace, lead, qaClaudeOnlyBudget(null), where)
  await crawlJob(db, workspace, job, { nativeOnly: true, get: site(`${where} M5V 2T6`), gapMs: 0, now: at * 1000 })
  assert.deepEqual(await db.get('SELECT jurisdiction, person, address, source_url FROM published_work_email_display WHERE tenant_id = ? AND lead_id = ?',
    [workspace, lead]), { jurisdiction: 'CA', person: buyer, address, source_url: team })
  const readAborted = new AbortController()
  const get = site(`${where} M5V 2T6`)
  await crawlJob(db, workspace, job, { nativeOnly: true, get: async url => {
    if (url === `${origin}/robots.txt`) readAborted.abort()
    return get(url)
  }, signal: readAborted.signal, gapMs: 0, now: at * 1000 })
  assert.equal(await db.get('SELECT address FROM published_work_email_display WHERE tenant_id = ? AND lead_id = ?', [workspace, lead]), undefined)
})
