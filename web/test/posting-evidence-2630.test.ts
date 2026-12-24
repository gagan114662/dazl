// #2609 (review on PR #2630): on a hiring search, the missing-posting note clears only for a stored row that is one posting. Rows come
// from the writers' own functions where they have one (lib/signals/ats-gtm.ts), else from the writer's template, named beside each;
// every address and company is invented.
import assert from 'node:assert/strict'
import test from 'node:test'
import { whyNow, HIRING_UNPROVEN } from '../lib/scan/why-now.ts'
import { atsPosting } from '../lib/discover/ats-posting-url.ts'
import { boardTitleAudit, fullListingAuditRows, postingEvidence, type GtmHiring } from '../lib/signals/ats-gtm.ts'

const base = { signal: 'Example Vendor raised a Series A round.', source_url: 'https://vendor.example/news/series-a', event_date: '2026-11-20', score: 65, fit: 4, intent: 3 }
const hiringSearch = 'SaaS companies that are hiring'
type Row = { connector: string; kind: string; value: string; label: string; source_url: string }
const noteFor = (row: Row) => whyNow({ ...base, enrichments: [row] }, hiringSearch).missing
const read = Date.parse('2026-12-01T00:00:00Z') / 1000, day = '2026-12-01'

// A Greenhouse board on the company's own careers domain: each posting's absolute_url is the company's page with ?gh_jid=.
const greenhouse: GtmHiring = {
  board: 'greenhouse', via: 'domain', domain: 'vendor.example', titleFilter: 'gtm', datedCapped: false,
  postings: [
    { title: 'Account Executive', date: '2026-11-28', url: 'https://vendor.example/careers/job?gh_jid=4012345', location: null },
    { title: 'Sales Manager', date: '2026-11-20', url: 'https://vendor.example/careers/job?gh_jid=4012346', location: 'Remote' },
  ],
  newest: '2026-11-28', url: 'https://boards.greenhouse.io/examplevendor', boardUrl: 'https://boards.greenhouse.io/examplevendor',
  allTitles: ['Account Executive', 'Sales Manager', 'Sales Development Representative'], listedCount: 3,
  allListed: ['Account Executive', 'Sales Manager', 'Sales Development Representative', 'Office Manager'], listedCountAll: 4,
}
// A Lever board, whose postings live on the board itself.
const lever: GtmHiring = {
  board: 'lever', via: 'domain', domain: 'vendor.example', titleFilter: 'gtm', datedCapped: false,
  postings: [
    { title: 'Account Executive', date: '2026-11-28', url: 'https://jobs.lever.co/examplevendor/7c1f9a52-3b8e-4d6a-9f21-5e0c4b7d8a13', location: 'Toronto' },
    { title: 'Sales Manager', date: '2026-11-20', url: 'https://jobs.lever.co/examplevendor/0b6e2d41-8a3c-4f17-b5d9-2c7e1a9f3d60', location: null },
    { title: 'Solutions Engineer', date: '2026-11-12', url: 'https://jobs.lever.co/examplevendor/e94a7c03-5d2b-4b8e-a1f6-7d3c9e0b2a54', location: null },
  ],
  newest: '2026-11-28', url: 'https://jobs.lever.co/examplevendor', boardUrl: 'https://jobs.lever.co/examplevendor',
  allTitles: ['Account Executive', 'Sales Manager', 'Solutions Engineer', 'Sales Development Representative'], listedCount: 4,
  allListed: ['Account Executive', 'Sales Manager', 'Solutions Engineer', 'Sales Development Representative', 'Office Manager'], listedCountAll: 5,
}
const titles = (g: GtmHiring) => g.postings.map(p => p.title)
// lib/signals/index.ts: the board's open-role count; at the one posting when the board lists one role, else at the board's front page
const openRoles = (n: number, label: string, url: string): Row => ({ connector: 'signals:greenhouse', kind: 'hiring', value: `${n} open role${n === 1 ? '' : 's'} (generic hiring; posting date unknown - the row date is when the board was read, not a posting date)`, label, source_url: url })
const subtests = async (t: test.TestContext, rows: Row[], expected: string[]) => {
  for (const row of rows) await t.test(`${row.connector} ${row.kind} "${row.value}" at ${row.source_url}`, () => assert.deepEqual(noteFor(row), expected))
}

test('#2609: a row about a whole board keeps the note, though the board belongs to the company', async t => {
  await subtests(t, [
    openRoles(3, greenhouse.allTitles.join('; '), greenhouse.url),
    // lib/signals/index.ts and lib/scan/sales-hiring-gate.ts: the dated sales count, at the board's front page when it counts more than one
    { connector: 'signals:lever-gtm', kind: 'hiring', value: `3 sales/GTM roles posted, newest ${lever.newest}`, label: `${titles(lever).join('; ')} (3 of 3 dated shown; 4 listed titles)`, source_url: lever.url },
    ...boardTitleAudit(lever, read, day, null),
    ...fullListingAuditRows('greenhouse', greenhouse.boardUrl, greenhouse.allListed, new Set(titles(greenhouse).map(x => x.toLowerCase())), read, day, null),
  ], [HIRING_UNPROVEN])
})

test('#2609: a row whose address is not https, or no address, keeps the note', async t => {
  // lib/signals/index.ts stores a one-role board's absolute_url as the board gives it
  await subtests(t, [
    openRoles(1, 'Account Executive', 'http://vendor.example/careers/job?gh_jid=4012345'),
    openRoles(1, 'Account Executive', '/careers/job?gh_jid=4012345'),
  ], [HIRING_UNPROVEN])
})

test('#2609: a lead whose page is a posting on a board whose record dazl does not read keeps the note', () => {
  const url = 'https://job-boards.eu.greenhouse.io/examplevendor/jobs/4012345'
  assert.equal(atsPosting(url), null)
  assert.deepEqual(whyNow({ ...base, source_url: url }, hiringSearch).missing, [HIRING_UNPROVEN])
})

test('#2609: a row that is one posting clears the note, wherever the posting lives', async t => {
  await subtests(t, [
    // lib/signals/ats-gtm.ts postingEvidence: on the company's careers page (?gh_jid=), and on the board
    ...postingEvidence(greenhouse, read, null),
    ...postingEvidence(lever, read, null),
    openRoles(1, 'Account Executive', 'https://vendor.example/careers/job?gh_jid=4012345'),
    // lib/scan/sales-hiring-gate.ts: the vacancy the careers-page check verified. A dated one was read from the board posting it links;
    // an undated one is the company's own vacancy page.
    { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open sales role on its careers page: Account Executive - posted 2026-11-28', label: 'Greenhouse first-published date read from the linked posting; Account Executive, Toronto. Apply now.', source_url: 'https://boards.greenhouse.io/examplevendor/jobs/4012345' },
    { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open sales role on its careers page: Account Executive', label: 'Account Executive, Toronto. Apply now.', source_url: 'https://vendor.example/careers/account-executive' },
    // lib/scan/sales-hiring-gate.ts: a posting the verifier read on its board
    { connector: 'scan:verified-posting', kind: 'hiring', value: 'Open role on its job board: Account Executive - posted 2026-11-28', label: 'Requested role: account executive; Account Executive, Toronto. Own new business across the region.', source_url: lever.postings[0].url },
  ], [])
})
