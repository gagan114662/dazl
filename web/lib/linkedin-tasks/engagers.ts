// People who engaged with a LinkedIn post, as leads (launch brief, Step 4: a LinkedIn signal plus a profile link is a shown lead).
//   1. A discovery run that turns up public LinkedIn posts about what the user asked for queues one read of each post's comments
//      (enqueuePostEngagement). Only when the workspace has connected dazl Connect: the read happens in the user's own browser.
//   2. When the extension posts who it saw (onPostEngagementResult), each person becomes a lead of the same request: their name and
//      headline as LinkedIn printed them, their own profile link, and the post as the proof of the signal.
// Leads can only be added to a running scan, and the read arrives minutes or hours after the scan ended, so the people land in a
// small scan of their own that carries the original request. Nothing is inferred: no company, no email, no date dazl did not read.
import { createHash, randomBytes } from 'node:crypto'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { addEnrichmentTx } from '../connectors/store.ts'
import { enqueueTask } from './store.ts'
import { engagerOk, taskUrlOk, type ReadEngager } from './limits.ts'
import { hasExtension } from './buyers.ts'
import { companyFromHeadline } from './competitor-person.ts'
import { addressNamesTarget, linkedinPostUrl, verifiedCompetitorPost } from './competitor-posts.ts'
import { competitorTarget, savedCompetitorTargets } from './competitor-targets.ts'
import { buyerTitle } from '../connectors/sitecrawl.ts'
import { isPersonName } from '../people/job-title-name.ts'

export const MAX_POSTS_PER_SCAN = 3      // each read is one of the workspace's 40 LinkedIn pages a day
export const MAX_PEOPLE_PER_POST = 20
export const ENGAGER_SOURCE_KIND = 'discover'
export const COMPETITOR_SIGNAL_KIND = 'competitor_engagement'
// A question mark in any script that has one; a link's own query string does not make a question.
const asksQuestion = (comment: string): boolean => /[?\uFF1F\u00BF\u061F]/.test(comment.replace(/https?:\/\/\S+/gi, ''))
const ref = (jobId: string) => `post:${jobId}`
// A company name as letters and digits only, so a page name (signal-digest) and a headline's company (Signal Digest) compare.
const companyLetters = (name: string): string => {
  let decoded = name
  try { decoded = decodeURIComponent(name) } catch { /* a malformed escape compares as written */ }
  return decoded.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

// The LinkedIn post pages among the URLs a run saw, in the shape the extension may open; one per post, at most MAX_POSTS_PER_SCAN.
export function linkedinPostUrls(urls: Iterable<string | null | undefined>): string[] {
  const out: string[] = []
  for (const u of urls) {
    const ok = taskUrlOk('post_engagement', u)
    if (ok && !out.includes(ok)) out.push(ok)
    if (out.length >= MAX_POSTS_PER_SCAN) break
  }
  return out
}

export async function enqueuePostEngagement(db: Db, tenantId: string, jobId: string, urls: Iterable<string | null | undefined>, now?: number): Promise<number> {
  const posts = linkedinPostUrls(urls)
  if (!posts.length || !(await hasExtension(db, tenantId))) return 0
  let queued = 0
  for (const url of posts) if (await enqueueTask(db, tenantId, 'post_engagement', url, ref(jobId), now)) queued++
  return queued
}

export const MAX_COMPETITOR_POST_READS = 6
const MAX_POST_AGE_S = 30 * 86_400
// The LinkedIn posts a run found that a confirmed competitor wrote in the last 30 days (competitor-posts.ts), each queued for the
// user's own browser to read who commented. A post is read here only through `read`, the scan's own public page reader, to get the
// page's JSON-LD; nothing is read or queued while the workspace has no connected dazl Connect.
// A post this workspace already queued in the last 30 days is not read again: a weekly play finds the same posts again, and a
// second read would bring the same commenters back as new leads. Posts whose address names a competitor are read first.
export async function enqueueCompetitorPosts(db: Db, tenantId: string, jobId: string, urls: Iterable<string | null | undefined>, targets: readonly string[], read: (url: string) => Promise<string[] | null>, now = Math.floor(Date.now() / 1000)): Promise<number> {
  if (!targets.length || !(await hasExtension(db, tenantId))) return 0
  const found = [...new Set([...urls].map(linkedinPostUrl).filter((url): url is string => !!url))]
  const fresh: string[] = []
  for (const url of found) if (!(await db.get("SELECT 1 AS x FROM li_tasks WHERE tenant_id = ? AND kind = 'post_engagement' AND url = ? AND status <> 'failed' AND created_at > ?", [tenantId, url, now - MAX_POST_AGE_S]))) fresh.push(url)
  const candidates = [...fresh.filter(url => addressNamesTarget(url, targets)), ...fresh.filter(url => !addressNamesTarget(url, targets))].slice(0, MAX_COMPETITOR_POST_READS)
  const posts = await Promise.all(candidates.map(async url => verifiedCompetitorPost(url, await read(url).catch(() => null), targets, now * 1000)))
  let queued = 0
  for (const post of posts) {
    if (!post || queued >= MAX_POSTS_PER_SCAN) continue
    const author = new URL(post.competitor).pathname.slice(1, -1)
    if (await enqueueTask(db, tenantId, 'post_engagement', post.url, `competitor_post:${jobId}:${Date.parse(post.published_at)}:${author}`, now)) queued++
  }
  return queued
}

export type EngagerOutcome = { stored: number } | 'not_a_post_task'
export async function onPostEngagementResult(db: Db, tenantId: string, taskId: string, now = Math.floor(Date.now() / 1000)): Promise<EngagerOutcome> {
  return db.tx(function* (t: Tx): TxBody<EngagerOutcome> {
    const task = yield* t.get<{ kind: string; url: string; requested_by: string | null }>("SELECT kind, url, requested_by FROM li_tasks WHERE id = ? AND tenant_id = ? AND status = 'done'", [taskId, tenantId])
    const m = task?.kind === 'post_engagement' ? /^(post|competitor_post):([^:]{1,80})(?::(\d{1,16})(?::((?:company|in)\/[a-z0-9%_.-]{1,100}))?)?$/.exec(task.requested_by ?? '') : null
    if (!task || !m) return 'not_a_post_task'
    const origin = yield* t.get<{ query: string | null; seller: string | null; offer: string | null; icp: string | null }>('SELECT query, seller, offer, icp FROM scan_jobs WHERE id = ? AND user_id = ?', [m[2], tenantId])
    if (!origin) return 'not_a_post_task'
    const res = yield* t.get<{ payload: string }>('SELECT payload FROM li_results WHERE task_id = ? AND tenant_id = ?', [taskId, tenantId])
    let people: ReadEngager[] = []
    try { people = ((JSON.parse(res?.payload ?? '{}') as { people?: unknown[] }).people ?? []).map(engagerOk).filter((p): p is ReadEngager => !!p).slice(0, MAX_PEOPLE_PER_POST) } catch { people = [] }
    if (!people.length) return { stored: 0 }
    let profile: unknown = null
    try { profile = origin.icp ? JSON.parse(origin.icp) : null } catch { profile = null }
    const criteria = profile && typeof profile === 'object' && !Array.isArray(profile) ? profile as { who?: unknown } : null
    const roles = Array.isArray(criteria?.who) ? criteria.who.filter((role): role is string => typeof role === 'string').join('; ') : ''
    const targets = new Set(savedCompetitorTargets(profile))
    const competitor = m[1] === 'competitor_post'
    const published = m[3] ? Number(m[3]) : NaN
    const author = m[4] ? `https://www.linkedin.com/${m[4]}/` : ''
    if (competitor && (!targets.has(author) || !Number.isSafeInteger(published) || published > now * 1000 || now * 1000 - published > 30 * 86_400_000)) return { stored: 0 }
    // The post's own publication day: a label on the lead (published_at), never the day this person commented.
    const postDay = competitor ? new Date(published).toISOString().slice(0, 10) : null
    // A company page's own staff comment on its posts: a headline naming the competitor's page is not a prospect.
    const ownCompany = /^https:\/\/www\.linkedin\.com\/company\/([^/]+)\/$/.exec(author)?.[1]
    const matched = competitor ? people.flatMap(person => {
      const headline = companyFromHeadline(person.title)
      if (!person.comment || !headline || !isPersonName(person.name) || targets.has(competitorTarget(person.profile_url) ?? '')) return []
      if (ownCompany && companyLetters(headline.company) === companyLetters(ownCompany)) return []
      if (roles && !buyerTitle(headline.title, roles)) return []
      return [{ person, company: headline.company }]
    }) : people.map(person => ({ person, company: '' }))
    if (!matched.length) return { stored: 0 }
    const jobId = competitor ? createHash('sha256').update(`${tenantId}:${taskId}`).digest('hex').slice(0, 24) : randomBytes(12).toString('hex')
    const inserted = yield* t.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, seller, offer, icp, status) VALUES (?, ?, ?, '(from request)', '-', ?, ?, ?, ?, 'running') ON CONFLICT (id) DO NOTHING",
      [jobId, tenantId, 'LinkedIn: people engaging with a post', origin.query, origin.seller, origin.offer, origin.icp])
    if (!inserted.changes) return { stored: 0 }
    const day = new Date(now * 1000).toISOString().slice(0, 10)
    let stored = 0
    for (const { person: p, company } of matched) {
      const leadId = randomBytes(12).toString('hex')
      // #1588: a comment that asks a question ranks above another comment on a competitor's post.
      const asks = competitor && asksQuestion(p.comment ?? '')
      const score = asks ? 60 : 55
      const r = yield* t.run(`INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, score, evidence_excerpt, event_date, date_status, retrieved_at, confidence, dedup_key, fit, intent, why, source_kind, timing_note, published_at, signal_kind)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'undated', ?, 55, ?, 3, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [leadId, jobId, p.name.slice(0, 150), company,
          competitor ? `Commented on a LinkedIn post by ${author.replace(/^https:\/\/www\./, '').replace(/\/$/, '')}, a competitor you named.` : p.comment ? 'Commented on this LinkedIn post.' : 'Engaged with this LinkedIn post (a comment or a reaction).',
          task.url, score, (p.comment ?? p.title).slice(0, 400), now, `li:${p.profile_url}`, asks ? 4 : 3,
          competitor ? `Read in your browser. ${asks ? 'Their comment asks a question. ' : ''}Company details and fit beyond the displayed title are not yet confirmed.` : 'Read in your own browser by dazl Connect.', ENGAGER_SOURCE_KIND,
          competitor ? `The post was published ${postDay}. LinkedIn shows who commented, not when.` : 'LinkedIn shows who engaged, not when. Open the post to see its date.',
          postDay, competitor ? COMPETITOR_SIGNAL_KIND : null])
      if (!r.changes) continue
      stored++
      yield* addEnrichmentTx(t, tenantId, leadId, { connector: 'discover', kind: 'person', value: `${p.name}, ${p.title}`.slice(0, 254), label: 'as shown on LinkedIn', confidence: null, source_url: p.profile_url, source_date: day, retrieved_at: now })
      yield* addEnrichmentTx(t, tenantId, leadId, { connector: 'discover', kind: 'linkedin', value: p.profile_url, label: 'their LinkedIn profile', confidence: null, source_url: task.url, source_date: day, retrieved_at: now })
    }
    yield* t.run("UPDATE scan_jobs SET status = 'done', candidates = ?, verified = ?, needs_review = 0, dropped = 0, finished_at = ? WHERE id = ? AND status = 'running'", [matched.length, stored, now, jobId])
    return { stored }
  })
}
