import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { campaignDetail } from '../lib/outreach/campaign-detail.ts'
import { historyCampaignsDb, listCampaignsNow } from '../lib/outreach/campaigns.ts'
import { campaignStatus, currentQual, currentRun, historyStatus, runStatusOf } from '../lib/run-status.ts'
import { SEARCH_FORM_HREF } from '../lib/search-entry.ts'

const tenant = 'A', id = 'a'.repeat(24)

async function nextSteps(raw: Database.Database) {
  const db = sqliteDb(raw)
  const detail = (await campaignDetail(db, tenant, id))!
  const job = { ...detail.job, id, lead_count: detail.leads.length }
  const [campaign] = await listCampaignsNow(raw, tenant)
  const [past] = await historyCampaignsDb(db, tenant, [id])
  const list = campaignStatus(campaign, job).next
  return {
    Campaigns: { text: list.label, href: list.href },
    'Campaign detail': currentRun(runStatusOf(job), currentQual(detail.leads), id).next,
    'Past scans': historyStatus(job, campaignStatus(past, job)).next,
  }
}

test('PR #2495 F24: a saved public request takes Campaigns and Past scans back to the same leads', async () => {
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    // Recorded request wording from request-lead-ready.test.ts, with the location removed.
    const signal = 'Looking for a reliable housekeeper for our home twice a week'
    const post = 'https://housekeeper.example/jobs/1'
    const date = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
    db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, candidates)
      VALUES (?, ?, 'Cleaning service', '(from request)', '-', 'Find public housekeeping requests', 'running', 2)`).run(id, tenant)
    const insert = db.prepare(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, event_date, fit, intent, source_kind)
      VALUES (?, ?, 'Requester on housekeeper.example', ?, ?, ?, 4, 3, 'discover')`)
    insert.run('posted', id, signal, post, date)
    insert.run('undated', id, signal, 'https://housekeeper.example/jobs/2', null)
    addEnrichment(db, tenant, 'posted', { connector: 'discover', kind: 'request_reply', value: 'Reply through the post on housekeeper.example.', label: null, confidence: null, source_url: post, source_date: date, retrieved_at: 1 })
    db.prepare("UPDATE scan_jobs SET status = 'done', verified = 1, needs_review = 1, dropped = 0 WHERE id = ?").run(id)

    const reply = { text: 'Reply on the public post', href: `/app/leads?job_id=${id}` }
    assert.deepEqual(await nextSteps(db), { Campaigns: reply, 'Campaign detail': reply, 'Past scans': reply })

    db.prepare("UPDATE leads SET event_date = NULL WHERE id = 'posted'").run()
    const held = await nextSteps(db)
    assert.match(held.Campaigns.text, /Change the search$/)
    assert.equal(held.Campaigns.href, SEARCH_FORM_HREF)
    assert.deepEqual(held['Campaign detail'], { text: 'Change the search', href: SEARCH_FORM_HREF })
    assert.deepEqual(held['Past scans'], held.Campaigns)
  } finally { db.close() }
})
