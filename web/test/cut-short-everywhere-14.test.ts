// GetFoolish/dazl-qa#14, what was left after the partial-result notice shipped on the open scan's page. The notice reads the
// scan's own status. Every OTHER place that lists a scan (the past scans on Leads, the Campaigns list, one campaign's page,
// Home, the readiness list, the email after a repeating play's run) is built from the history record, which never carried
// what made the result partial, so the same cut-short scan read there as an ordinary "N found".
// Here: a real store, a real run report written the way the runner writes it, and the real functions each screen calls.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateRunReport, writeRunReport } from '../lib/scan/run-report.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { recordedPartialSources } from '../lib/scan/outcome-detail.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { campaignStatus, historyStatus, runStatusOf } from '../lib/run-status.ts'
import { journey } from '../lib/journey.ts'
import { recentPlays } from '../lib/readiness.ts'
import { composePlayRunMail } from '../lib/play-mail.ts'

const discover = (over: Record<string, unknown>) => ({ discover: { note: null, budget: 'full', searches: 9, requests: 2, passes: 1, returned: 3, shown: 2, usd: 0.4, ...over } })
function store() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateRunReport(db)
  let n = 0
  // a finished scan of `user` that kept `leads` leads, with the given report for its current attempt (attempt 2)
  const finished = (user: string, query: string, report: unknown, o: { leads?: number; status?: string; reportAttempt?: number } = {}) => {
    const id = createJob(db, user, { business_name: 'x', industry: 'i', location: 'l' })
    db.prepare("UPDATE scan_jobs SET query = ?, status = 'running', attempts = 2, candidates = 3, verified = 2, needs_review = 1, dropped = 0, created_at = ? WHERE id = ?").run(query, 1_800_000_000 + ++n, id)
    for (let i = 0; i < (o.leads ?? 3); i++) db.prepare('INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, ?, ?, ?)').run(`${id}-${i}`, id, `Company ${i}`, 'a dated reason', 'https://example.com/p')
    if ((o.status ?? 'done') !== 'running') db.prepare('UPDATE scan_jobs SET status = ? WHERE id = ?').run(o.status ?? 'done', id)
    if (report) assert.equal(writeRunReport(db, id, o.reportAttempt ?? 2, report, {}), true)
    return id
  }
  return { raw: db, db: sqliteDb(db), finished }
}

test('dazl-qa#14 the history record of a cut-short scan carries the cause; an ordinary scan, a running one and another account\'s carry none', async () => {
  const s = store()
  const cut = s.finished('A', 'cut short', discover({ stop: 'max_tokens' }))
  const later = s.finished('A', 'second pass', discover({ stop: 'end_turn', cut_short: ['second_pass_no_room', 'people_pass_partial_room'] }))
  const plain = s.finished('A', 'ordinary', discover({ stop: 'end_turn' }))
  const noReport = s.finished('A', 'no report', null)
  const stale = s.finished('A', 'older attempt', discover({ stop: 'max_tokens' }), { reportAttempt: 1 })
  const running = s.finished('A', 'still running', discover({ stop: 'max_tokens' }), { status: 'running' })
  const jobs = await historyJobs(s.db, 'A')
  const by = (id: string) => jobs.find(j => j.id === id)!
  assert.match(by(cut).partial_sources.join(' '), /cut off before it finished/)
  assert.match(by(later).partial_sources.join(' '), /no room for a second search/)
  assert.match(by(later).partial_sources.join(' '), /only some of the leads/)
  for (const [id, why] of [[plain, 'ended on its own'], [noReport, 'nothing recorded'], [stale, "an earlier attempt's report does not describe this one"], [running, 'not finished']] as const)
    assert.deepEqual(by(id).partial_sources, [], why)
  // owner-scoped: another account asking about this scan reads nothing
  assert.deepEqual(await recordedPartialSources(s.db, 'B', { id: cut, status: 'done' }), [])
  assert.deepEqual(await recordedPartialSources(s.db, 'A', { id: 'nope', status: 'done' }), [])
  assert.deepEqual(await recordedPartialSources(s.db, 'A', { id: cut, status: 'enriching' }), [], 'only a finished scan')
})

test('dazl-qa#14 every list built from that record says the result is partial and why, and keeps its leads', async () => {
  const s = store()
  const cut = s.finished('A', 'cut short', discover({ stop: 'max_tokens' }))
  const plain = s.finished('A', 'ordinary', discover({ stop: 'end_turn' }))
  const jobs = await historyJobs(s.db, 'A')
  const job = jobs.find(j => j.id === cut)!, ok = jobs.find(j => j.id === plain)!
  const WHY = /cut off before it finished.*may be incomplete/

  // the recorded outcome (Leads history when the campaigns read failed, the campaign page)
  const o = scanOutcome(job)
  assert.equal(o.kind, 'leads', 'still a result with leads')
  assert.match(o.partial ?? '', WHY)
  assert.match(o.partial ?? '', /^Finding leads and checking their proof/)
  assert.doesNotMatch(o.partial ?? '', /search:claude_discover/)
  assert.match(job.partial_sources[0], /^search:claude_discover/)
  assert.match(o.detail ?? '', /Partial: /)
  assert.equal(scanOutcome(ok).partial, undefined)
  assert.match(runStatusOf(job).partial ?? '', WHY)
  assert.equal(runStatusOf(ok).partial, undefined)
  assert.match(historyStatus(job, undefined).run.partial ?? '', WHY)

  // the Campaigns card and the Leads history card restate the run from its leads as they are now: the cause survives that,
  // also when the restated run replaces the detail (every lead research-only, every lead rejected)
  const q = { sourceChecked: 2, confirmedByYou: 0, needsReview: 1, unverified: 0, rejected: 0 }
  const card = (qualification: typeof q & { research?: number }) => campaignStatus({ next: { label: 'Review', href: '/x' }, query: 'cut short', discovery: { leads: 3 }, qualification }, job).run!
  assert.match(card(q).partial ?? '', WHY)
  assert.equal(card(q).group, 'results')
  assert.match(card({ ...q, sourceChecked: 0, needsReview: 0, research: 3 }).partial ?? '', WHY, 'research only')
  assert.match(card({ ...q, sourceChecked: 0, needsReview: 0, rejected: 3 }).partial ?? '', WHY, 'all rejected')
  assert.equal(campaignStatus({ next: { label: 'Review', href: '/x' }, query: 'ordinary', discovery: { leads: 3 }, qualification: q }, ok).run!.partial, undefined)

  // Home
  const home = (list: typeof jobs) => journey({ profile: { sells: 'things' }, jobs: list.map(j => ({ ...j, test_only: false })) as never, leads: [], drafts: null })
  const h = home([job])
  assert.equal(h.play?.id, cut)
  assert.match(h.partial ?? '', WHY)
  assert.equal(home([ok]).partial, undefined)

  // the readiness list's short words
  assert.match(recentPlays([job] as never, 1)[0].outcome, /; partial result$/)
  assert.doesNotMatch(recentPlays([ok] as never, 1)[0].outcome, /partial/)
})

test('dazl-qa#14 the email after a repeating play\'s run says when that run was cut short, and says nothing otherwise', () => {
  const base = { userId: 'A', to: 'a@example.com', jobId: 'a'.repeat(24), query: 'Find roofers', total: 1, leads: [{ company: 'Acme', signal: 'hiring' }], base: 'https://dazl.ai' }
  const mail = composePlayRunMail({ ...base, partial: ['search:claude_discover (its answer was cut off before it finished)'] })
  assert.match(mail.text, /This run's result is partial: .*cut off before it finished.* - the result may be incomplete\./)
  assert.doesNotMatch(mail.text, /search:claude_discover/)
  assert.match(mail.text, /- Acme: hiring/, 'the leads it kept are still listed')
  for (const partial of [undefined, null, []]) assert.doesNotMatch(composePlayRunMail({ ...base, partial }).text, /partial/)
  // one line: a cause can never break the message into headers
  assert.doesNotMatch(composePlayRunMail({ ...base, partial: ['x\r\nBcc: someone@example.com'] }).text, /\nBcc:/)
})

test('partial-search notices use a generic source name for unknown step identifiers', () => {
  const o = scanOutcome({ id: 'scan', status: 'done', error: null, candidates: 1, verified: 1,
    partial_sources: ['collector:private_step (internal diagnostic)', 'search:tinyfish (1 of 3 requests failed)'] })
  assert.match(o.partial ?? '', /A search source; Web search \(1 of 3 requests failed\)/)
  assert.doesNotMatch(o.partial ?? '', /private_step|internal diagnostic|tinyfish/)
})

test('partial job-board notices and saved-play emails keep the failed request count', () => {
  const boards = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby' }
  for (const [key, name] of Object.entries(boards)) {
    const id = `ats:${key}`
    const { partial_sources } = outcomeInputs(null, [{ collector: id, status: 'partial:1_of_3' }], 'done')
    assert.equal(partial_sources[0], `${id} (1 of 3 requests failed)`)
    const o = scanOutcome({ id: 'scan', status: 'done', error: null, candidates: 1, verified: 1, partial_sources })
    const mail = composePlayRunMail({ userId: 'A', to: 'a@example.test', jobId: 'a'.repeat(24), query: 'Find buyers',
      total: 1, leads: [{ company: 'Example Co', signal: 'hiring' }], base: 'https://dazl.ai', partial: partial_sources })
    const reason = `${name} job postings (1 of 3 requests failed)`
    assert.ok(o.partial?.includes(reason), o.partial)
    assert.ok(mail.text.includes(reason))
    assert.ok(!mail.text.includes(id))
  }
})
