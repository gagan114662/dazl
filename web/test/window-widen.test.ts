import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { windowNotice } from '../lib/scan/window-notice.ts'
import { widenRequest } from '../lib/scan/window.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan, createQueryJob, getJob, listLeads } from '../lib/scan/store.ts'
import type { Provider } from '../lib/llm/provider.ts'

// Owner direction #204: when the user's own window excluded results, say so and offer an explicit change; never relax it
// quietly. Instinct (#206): counts must survive source review, separate undated from older, leave quarantined out, and
// the action must say what it does (fills the search form, runs nothing). #198 live check (point 4): the leads page
// showed the counts with no way to widen.
const NOW = new Date('2026-10-26T12:00:00Z')
// The request of the #198 live check on dazl.ai.
const LIVE = 'Companies that recently announced opening a new office or facility in the past 90 days'

test('no window, or nothing excluded: no notice', () => {
  assert.equal(windowNotice([{ event_date: '2020-01-01' }], null, NOW), null)
  assert.equal(windowNotice([{ event_date: '2026-10-01' }, { event_date: '2026-07-28' }], 90, NOW), null, 'the cutoff day itself is inside')
})

test('counts come from the dates, so a source-reviewed lead (review_reason cleared) still counts; an older result offers a new search with twice the window', () => {
  const n = windowNotice([{ event_date: '2026-04-01' }, { event_date: '2026-07-27' }, { event_date: '2026-10-01' }], 90, NOW, LIVE)!
  assert.equal(n.older, 2)
  assert.equal(n.text, '2 results are older than your 90-day window. They are kept as research only: not drafted or sent, even after you review the source.')
  assert.deepEqual(n.widen, {
    request: 'Companies that recently announced opening a new office or facility in the past 180 days',
    days: 180,
    label: 'New search with a 180-day window',
    note: 'Opens the search form with your request set to the last 180 days. Nothing runs until you press Start search, and that search uses your usual search budget.',
  })
})

test('undated, invalid and future dates are counted apart and widening is not offered for them', () => {
  const n = windowNotice([{ event_date: null }, { event_date: '2026-02-30' }, { event_date: '2026-11-30' }], 90, NOW, LIVE)!
  assert.equal(n.older, 0)
  assert.equal(n.noDate, 3)
  assert.equal(n.widen, null)
  assert.match(n.text, /^3 leads have no usable date \(missing, invalid or in the future\)\. They are kept as research only/)
  const both = windowNotice([{ event_date: null }, { event_date: '2026-01-01' }], 90, NOW, LIVE)!
  assert.equal(both.text.startsWith('1 result is older than your 90-day window and 1 lead has no usable date'), true)
  assert.equal(both.widen?.days, 180, 'one older result is enough to offer it')
})

test('quarantined leads are left out; the widened window never exceeds 365 days', () => {
  assert.equal(windowNotice([{ event_date: '2026-01-01', quarantined_at: 5 }], 90, NOW, LIVE), null)
  assert.equal(windowNotice([{ event_date: '2024-01-01' }], 200, NOW, 'Clinics that opened a new site in the past 200 days')!.widen?.request, 'Clinics that opened a new site in the past 365 days')
  assert.equal(windowNotice([{ event_date: '2024-01-01' }], 365, NOW, 'Clinics that opened a new site in the past 365 days')!.widen, null)
})

test('the widened request keeps the words and language of the stated window and changes only its number', () => {
  assert.deepEqual(widenRequest('companies hiring in the last 2 weeks', 14), { request: 'companies hiring in the last 4 weeks', days: 28 })
  assert.deepEqual(widenRequest('empresas que contrataram nos últimos 3 meses', 90), { request: 'empresas que contrataram nos últimos 6 meses', days: 180 })
  assert.deepEqual(widenRequest('entreprises qui recrutent dans les 15 derniers jours', 15), { request: 'entreprises qui recrutent dans les 30 derniers jours', days: 30 })
  assert.deepEqual(widenRequest('agencies that hired a head of sales in the last 1 month', 30), { request: 'agencies that hired a head of sales in the last 2 months', days: 60 })
  assert.deepEqual(widenRequest('startups that raised a seed round this month', 30), { request: 'startups that raised a seed round in the past 2 months', days: 60 })
  assert.deepEqual(widenRequest('startups that raised a seed round in the past month', 30), { request: 'startups that raised a seed round in the past 2 months', days: 60 })
  // Months stay months: twelve of them is the widest a month count can say within a year.
  assert.deepEqual(widenRequest('clinics that opened in the past 7 months', 210), { request: 'clinics that opened in the past 12 months', days: 360 })
  assert.equal(widenRequest('clinics that opened in the past 12 months', 360), null, 'no wider month count fits in a year')
})

test('a request that states no window (the window came from the saved profile) gets one sentence stating the wider window', () => {
  assert.deepEqual(widenRequest('Independent dental practices in Ohio. Exclude chains.', 90), { request: 'Independent dental practices in Ohio. Exclude chains. Only signals from the last 180 days.', days: 180 })
  assert.equal(widenRequest('   ', 90), null)
})

test('an edited profile window wins over the window in the request text', async () => {
  const master = randomBytes(32)
  const db = new Database(':memory:'); migrateScan(db); migrateKeys(db)
  saveKey(db, 'A', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  const icp = { summary: 'Companies that opened a new office', who: ['Operations lead'], industries: [], sizes: [], where: [], signals: ['new office'], exclude: [], window_days: 30 }
  const id = createQueryJob(db, 'A', { query: LIVE, icp: JSON.stringify(icp) } as never)
  const dated: Record<string, string> = { 'Northwind Logistics': '2026-10-10', 'Larkspur Fabrication': '2026-09-01' } // 16 and 55 days before NOW
  const names = Object.keys(dated)
  const quote = (c: string) => `${c} opened a new office in Denver`
  const slug = (c: string) => c.replace(/\s/g, '')
  const prov: Record<'anthropic' | 'openai', Provider> = {
    anthropic: { research: async () => ({ text: JSON.stringify(names.map(c => ({ name: '', company: c, contact: null, signal: 'Opened a new office', source_url: `https://news.example/${slug(c)}`, excerpt: quote(c), event_date: dated[c], score: 80 }))), citedUrls: names.map(c => `https://news.example/${slug(c)}`) }) },
    openai: { research: async () => ({ text: '', citedUrls: [] }) },
  }
  const page = async (url: string) => { const c = names.find(n => url.includes(slug(n)))!; return { text: `News. On ${dated[c]}, ${quote(c)}. More.`, title: c, retrievedAt: 1 } }
  assert.equal(await runJob(db, claimKeyedJob(db, id)!, { providers: prov, master, fetchPage: page, judge: null, score: false, ground: false, now: NOW }), 'done')
  assert.equal(JSON.parse(getJob(db, 'A', id)!.icp!).window_days, 30)
  const leads = listLeads(db, 'A', id, 200, true) as { company: string; review_reason: string | null }[]
  assert.deepEqual(leads.map(l => [l.company, l.review_reason]).sort(), [['Larkspur Fabrication', 'outside_window'], ['Northwind Logistics', null]])
})
