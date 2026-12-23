// #1588: people who commented on a confirmed competitor's recent LinkedIn post, read in the user's own browser by dazl Connect,
// become leads that name the competitor, the post and its day. The post page is a production read (anonymised); the people the
// extension reads are invented; nothing here touches LinkedIn or a model.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { bothEngines } from './helpers/engines.ts'
import { pairLinkedIn } from './helpers/li-pair.ts'
import { completeTask, nextTask } from '../lib/linkedin-tasks/store.ts'
import { enqueueCompetitorPosts, onPostEngagementResult } from '../lib/linkedin-tasks/engagers.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'

const read = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/funding-post.json', import.meta.url), 'utf8')) as { url: string; blocks: string[] }
const page = new URL(read.url).pathname.split('/')[2].split('_')[0]
const COMPETITOR = `https://www.linkedin.com/company/${page}/`
const other = readFileSync(new URL('./fixtures/linkedin-post-synthetic.json', import.meta.url), 'utf8')
const OTHER_POST = (JSON.parse(other) as { '@id': string })['@id']
// The read's own datePublished is moved to `ms`, so the post falls inside (or outside) the 30-day window of the test's clock.
const publishedAt = (blocks: string[], ms: number) => blocks.map(b => JSON.stringify({ ...JSON.parse(b), datePublished: new Date(ms).toISOString() }))
const DAY = 86_400
const TEN_AM = Date.UTC(2026, 10, 23, 15, 0, 0) / 1000   // 10:00 in America/Toronto
const icp = JSON.stringify({ summary: 'Sales teams', who: ['Head of Sales'], industries: [], sizes: [], where: [], signals: [], exclude: [], competitor_targets: [COMPETITOR] })

async function seed(db: Db) {
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller, icp) VALUES ('j1', 'A', 'b', 'i', 'l', 'done', 'Sales leaders weighing a call coaching tool', 'Sales call coaching software', ?)", [icp])
}

bothEngines('#1588 only a confirmed competitor’s post from the last 30 days is queued, and only with dazl Connect paired', async ({ db }) => {
  await seed(db)
  const reads: string[] = []
  const pages: Record<string, string[]> = { [read.url]: publishedAt(read.blocks, (TEN_AM - 2 * DAY) * 1000), [OTHER_POST]: publishedAt([other], (TEN_AM - 2 * DAY) * 1000) }
  const reader = async (url: string) => { reads.push(url); return pages[url] ?? null }
  assert.equal(await enqueueCompetitorPosts(db, 'A', 'j1', [read.url, OTHER_POST], [COMPETITOR], reader, TEN_AM), 0)
  assert.deepEqual(reads, [], 'no page is read while the workspace has no connected extension')
  await pairLinkedIn(db, 'A', 'u1', 'America/Toronto', TEN_AM)
  assert.equal(await enqueueCompetitorPosts(db, 'A', 'j1', [OTHER_POST, read.url, `${read.url}?utm_source=share`], [COMPETITOR], reader, TEN_AM), 1)
  assert.deepEqual((await db.all<{ url: string }>("SELECT url FROM li_tasks WHERE tenant_id = 'A'")).map(t => t.url), [read.url], 'another author’s post is not queued')
  pages[read.url] = publishedAt(read.blocks, (TEN_AM - 31 * DAY) * 1000)
  assert.equal(await enqueueCompetitorPosts(db, 'B', 'j1', [read.url], [COMPETITOR], reader, TEN_AM), 0, 'an unpaired workspace')
  await pairLinkedIn(db, 'B', 'u2', 'America/Toronto', TEN_AM)
  assert.equal(await enqueueCompetitorPosts(db, 'B', 'j1', [read.url], [COMPETITOR], reader, TEN_AM), 0, 'a post older than 30 days')
})

bothEngines('#1588 each commenter who fits the play becomes a lead naming the competitor, the post and its day; a question ranks highest', async ({ db }) => {
  await seed(db)
  await pairLinkedIn(db, 'A', 'u1', 'America/Toronto', TEN_AM)
  assert.equal(await enqueueCompetitorPosts(db, 'A', 'j1', [read.url], [COMPETITOR], async () => publishedAt(read.blocks, (TEN_AM - 2 * DAY) * 1000), TEN_AM), 1)
  const next = await nextTask(db, 'A', TEN_AM + 5, () => 0.5)
  assert.ok('task' in next, JSON.stringify(next))
  assert.equal(await completeTask(db, 'A', next.task.id, { people: [
    { name: 'Jane Doe', title: 'Head of Sales at Example Analytics', profile_url: 'https://www.linkedin.com/in/jane-doe-1/', comment: 'Does this work for teams that sell outside North America?' },
    { name: 'John Roe', title: 'Head of Sales at Sample Robotics', profile_url: 'https://www.linkedin.com/in/john-roe-2/', comment: 'We moved off a tool like this last year.' },
    { name: 'Sam Poe', title: 'Head of Sales at Placeholder Labs', profile_url: 'https://www.linkedin.com/in/sam-poe-3/' },
    { name: 'Alex Moe', title: 'Student at Sample University', profile_url: 'https://www.linkedin.com/in/alex-moe-4/', comment: 'Is this for students too?' },
  ] }, TEN_AM + 30), 'stored')
  assert.deepEqual(await onPostEngagementResult(db, 'A', next.task.id, TEN_AM + 31), { stored: 2 }, 'a reaction without a comment, and a title outside the play’s roles, are not leads')
  const leads = await db.all<Record<string, unknown> & { id: string }>("SELECT l.* FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE j.user_id = 'A' ORDER BY l.score DESC, l.name")
  const signal = `Commented on a LinkedIn post by linkedin.com/company/${page}, a competitor you named.`
  assert.deepEqual(leads.map(l => [l.name, l.company, l.signal, l.source_url, l.evidence_excerpt, l.event_date, l.date_status, l.published_at, l.signal_kind, Number(l.retrieved_at), Number(l.score), Number(l.confidence), Number(l.intent), l.timing_note]), [
    ['Jane Doe', 'Example Analytics', signal, read.url, 'Does this work for teams that sell outside North America?', null, 'undated', '2026-11-21', 'competitor_engagement', TEN_AM + 31, 60, 60, 4, 'The post was published 2026-11-21. LinkedIn shows who commented, not when.'],
    ['John Roe', 'Sample Robotics', signal, read.url, 'We moved off a tool like this last year.', null, 'undated', '2026-11-21', 'competitor_engagement', TEN_AM + 31, 55, 55, 3, 'The post was published 2026-11-21. LinkedIn shows who commented, not when.'],
  ])
  const enrichments = await db.all<{ kind: string; value: string }>("SELECT kind, value FROM lead_enrichments WHERE tenant_id = 'A' AND lead_id = ? ORDER BY kind", [leads[0].id])
  assert.deepEqual(enrichments.map(e => [e.kind, e.value]), [['linkedin', 'https://www.linkedin.com/in/jane-doe-1/'], ['person', 'Jane Doe, Head of Sales at Example Analytics']])
})

test('#1588 a play run with a confirmed competitor queues that competitor’s post the run found for dazl Connect', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  saveKey(raw, 'T', 'anthropic', 'sk-ant-test', master)
  const now = Math.floor(Date.now() / 1000)
  await pairLinkedIn(sqliteDb(raw), 'T', 'u1', 'America/Toronto', now)
  raw.prepare("INSERT INTO watches (id, user_id, query, icp, next_run_at) VALUES ('w1', 'T', 'Sales leaders weighing a call coaching tool', ?, ?)").run(icp, now + 7 * DAY)
  const id = createQueryJob(raw, 'T', { query: 'Sales leaders weighing a call coaching tool', seller: 'Sales call coaching software', icp, watchId: 'w1' })
  const job = claimKeyedJob(raw, id)
  assert.ok(job)
  const canned: DiscoverResult = {
    leads: [{ company: 'Northwind Dental', domain: 'northwind-dental.example', signal: 'Opening a second clinic', signal_date: null, evidence_url: 'https://news.example/northwind', evidence_quote: 'Northwind Dental will open its second clinic', person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'expanding' }],
    seen: [
      { url: 'https://news.example/northwind', title: 'Northwind Dental', page_age: null, text: 'Northwind Dental will open its second clinic downtown.' },
      { url: read.url, title: 'Post', page_age: null, text: null },
      { url: OTHER_POST, title: 'Post', page_age: null, text: null },
    ],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  const posts: Record<string, string[]> = { [read.url]: publishedAt(read.blocks, (now - 2 * DAY) * 1000), [OTHER_POST]: publishedAt([other], (now - 2 * DAY) * 1000) }
  const result = await runJob(raw, job!, { master, fetchImpl: async () => new Response(null, { status: 403 }), discover: true,
    discoverImpl: async () => canned, enrichImpl: null,
    fetchPage: async url => posts[url] ? { text: 'A post', title: 'Post', retrievedAt: now, structured: posts[url] } : { fail: 'error' } })
  assert.equal(result, 'done')
  const tasks = raw.prepare("SELECT kind, url FROM li_tasks WHERE tenant_id = 'T'").all() as { kind: string; url: string }[]
  assert.deepEqual(tasks, [{ kind: 'post_engagement', url: read.url }])
})
