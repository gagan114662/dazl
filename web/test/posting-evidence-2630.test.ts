// #2609 (review on PR #2630): on a hiring search, the missing-posting note clears only for a stored row that is one posting. Each row is a
// shape a writer stores, named beside it; every address and company is invented.
import assert from 'node:assert/strict'
import test from 'node:test'
import { whyNow, HIRING_UNPROVEN } from '../lib/scan/why-now.ts'
import { atsPosting } from '../lib/discover/ats-posting-url.ts'

const base = { signal: 'Example Vendor raised a Series A round.', source_url: 'https://vendor.example/news/series-a', event_date: '2026-11-20', score: 65, fit: 4, intent: 3 }
const hiringSearch = 'SaaS companies that are hiring'
const noteFor = (row: { connector: string; kind: string; value: string; label: string; source_url: string }) => whyNow({ ...base, enrichments: [row] }, hiringSearch).missing

test('a row about a whole board keeps the note, though the board belongs to the company', async t => {
  const rows = [
    // lib/signals/index.ts: the board's open-role count, at the board's front page
    { connector: 'signals:greenhouse', kind: 'hiring', value: '3 open roles (generic hiring; posting date unknown - the row date is when the board was read, not a posting date)', label: 'Account Executive; Sales Manager; Solutions Engineer', source_url: 'https://boards.greenhouse.io/examplevendor' },
    // lib/signals/index.ts and lib/scan/sales-hiring-gate.ts: the dated sales count, at the front page when it counts more than one
    { connector: 'signals:lever-gtm', kind: 'hiring', value: '3 sales/GTM roles posted, newest 2026-11-28', label: 'Account Executive; Sales Manager; Solutions Engineer', source_url: 'https://jobs.lever.co/examplevendor' },
    // lib/signals/ats-gtm.ts boardTitleAudit: one listed title, at the front page
    { connector: 'signals:ashby-gtm', kind: 'hiring-role', value: 'Account Executive', label: 'Board listing audit (sales/GTM titles only): title listed on the board; its posting date was not read', source_url: 'https://jobs.ashbyhq.com/examplevendor' },
    // lib/signals/index.ts: one listed title, at the front page
    { connector: 'signals:greenhouse', kind: 'hiring-role', value: 'Account Executive', label: 'Board listing audit (all listed titles): title listed on the board; its posting date was not read', source_url: 'https://boards.greenhouse.io/examplevendor' },
    // lib/signals/ats-gtm.ts withRepostHistory: a listed title whose notes filled the 200-character label, so its audit wording was cut
    { connector: 'signals:greenhouse-gtm', kind: 'hiring-role', value: 'Account Executive', label: 'repost vs continued listing unknown, not renewed demand (board previously dated 2026-08-04, 2026-09-15, 2026-10-20, and more dates, first seen 2026-08-04); same posting unknown (also listed on lever)', source_url: 'https://boards.greenhouse.io/examplevendor' },
  ]
  for (const row of rows) await t.test(`${row.connector} ${row.kind} "${row.value}" at ${row.source_url}`, () => assert.deepEqual(noteFor(row), [HIRING_UNPROVEN]))
})

test('a posting on a board whose record dazl does not read keeps the note', () => {
  const url = 'https://job-boards.eu.greenhouse.io/examplevendor/jobs/4012345'
  assert.equal(atsPosting(url), null)
  assert.deepEqual(whyNow({ ...base, source_url: url }, hiringSearch).missing, [HIRING_UNPROVEN])
  // lib/signals/ats-gtm.ts postingEvidence: Greenhouse gives an EU-hosted board's posting as its address
  assert.deepEqual(noteFor({ connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Account Executive - posted 2026-11-28', label: 'location not stated; Greenhouse', source_url: url }), [HIRING_UNPROVEN])
})

test('a row that is one posting clears the note, wherever the posting lives', async t => {
  const rows = [
    // lib/signals/ats-gtm.ts postingEvidence: the posting on the board
    { connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Account Executive - posted 2026-11-28', label: 'location not stated; Greenhouse', source_url: 'https://boards.greenhouse.io/examplevendor/jobs/4012345' },
    // lib/signals/ats-gtm.ts postingEvidence: Greenhouse's absolute_url for the posting is the company's own careers page
    { connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Account Executive - posted 2026-11-28', label: 'location not stated; Greenhouse', source_url: 'https://vendor.example/careers/job?gh_jid=4012345' },
    // lib/scan/sales-hiring-gate.ts: the vacancy the careers-page check verified on the company's site, dated by its linked posting
    { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open role on its careers page: Account Executive - posted 2026-11-28', label: 'Requested role: account executive; Greenhouse first-published date read from the linked posting; "Account Executive, Toronto. Apply now."', source_url: 'https://vendor.example/careers/account-executive' },
    // lib/scan/sales-hiring-gate.ts: the same check on a vacancy whose page gives no posting day
    { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open sales role on its careers page: Account Executive', label: '"Account Executive, Toronto. Apply now."', source_url: 'https://vendor.example/careers/account-executive' },
    // lib/scan/sales-hiring-gate.ts: a posting the verifier read on its board
    { connector: 'scan:verified-posting', kind: 'hiring', value: 'Open role on its job board: Account Executive - posted 2026-11-28', label: 'Requested role: account executive; Account Executive, Toronto. Own new business across the region.', source_url: 'https://jobs.lever.co/examplevendor/7c1f9a52-3b8e-4d6a-9f21-5e0c4b7d8a13' },
  ]
  for (const row of rows) await t.test(`${row.connector} ${row.kind} "${row.value}" at ${row.source_url}`, () => assert.deepEqual(noteFor(row), []))
})
