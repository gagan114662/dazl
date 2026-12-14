// docs/SPEC.md rule 3: "Fixed numeric caps scale with the number of companies found, or live in config. None silently drop leads."
// The buyer-fit check made one call for the first 5 hiring leads and capped the rest "not checked". These tests prove it now checks
// every hiring lead in as many calls as it takes (one per BATCH_LEADS), stays bounded by the calls the run paid for under its cap, and
// names and counts the leads it could not check. The spend guard pays one post-finish call per prepay, never more than reserved.
// Generic fixtures only: invented companies, stub provider, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateScan } from '../lib/scan/store.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { applyBuyerFitGate, buyerFitCalls, BATCH_LEADS, FIT_CAP } from '../lib/scan/buyer-fit.ts'
import { SpendGuard, SpendRefused } from '../lib/llm/spend-guard.ts'
import { buyerFitWorstCaseUsd, estimateRun } from '../lib/scan/price-estimate.ts'
import { BUYER_FIT_LEADS_PER_CALL } from '../lib/scan/run-budget.ts'

const home = (i: number) => `Company ${i} makes scheduling software for service businesses of every size and helps their teams plan the week. `.repeat(3)
const quote = (i: number) => `Company ${i} makes scheduling software for service businesses`
function setup(n: number) {
  const db = new Database(':memory:'); migrateScan(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status) VALUES ('j','u','b','i','l','q','running')").run()
  const ins = db.prepare("INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, score, fit, why, company_domain, dedup_key) VALUES (?, 'j', '', ?, ?, ?, 80, 5, 'graded', ?, ?)")
  for (let i = 1; i <= n; i++) ins.run(`l${i}`, `Company ${i}`, `Company ${i} is hiring an account executive`, `https://jobs.example.test/${i}`, `company${i}.example`, `l${i}`)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j'").run()
  return db
}
const page = async (url: string) => { const i = Number(/company(\d+)\./.exec(url)?.[1]); return { text: home(i), title: `Company ${i}`, retrievedAt: 1 } }
// Answers yes for every company in the prompt, with the quote from that company's own page.
const yes = (): Provider & { calls: number; sizes: number[] } => {
  const p = { calls: 0, sizes: [] as number[], research: async () => ({ text: '', citedUrls: [] }), complete: async (_k: string, prompt: string) => {
    p.calls++
    const names = [...prompt.matchAll(/COMPANY (\d+): "Company (\d+)"/g)]
    p.sizes.push(names.length)
    return names.map(m => `COMPANY ${m[1]} | fit yes | quote ${quote(Number(m[2]))}`).join('\n')
  } }
  return p as Provider & { calls: number; sizes: number[] }
}
const fits = (db: Database.Database) => db.prepare('SELECT fit FROM leads ORDER BY id').all().map(r => (r as { fit: number }).fit)

test('12 hiring leads: all 12 are checked (more than the old 5), in calls of at most BATCH_LEADS', async () => {
  const db = setup(12), p = yes()
  const r = await applyBuyerFitGate(db, 'j', p, 'k', 'icp', { fetchPage: page })
  assert.equal(BATCH_LEADS, BUYER_FIT_LEADS_PER_CALL)
  assert.equal(p.calls, buyerFitCalls(12)); assert.equal(p.calls, 3)
  assert.ok(p.sizes.every(n => n <= BATCH_LEADS), JSON.stringify(p.sizes))
  assert.equal(r.confirmed, 12); assert.equal(r.notChecked, undefined)
  assert.ok(fits(db).every(f => f === 5))
})

test('only one call paid for: 5 leads are checked; the other 7 are capped with the reason named and counted', async () => {
  const db = setup(12), p = yes()
  const r = await applyBuyerFitGate(db, 'j', p, 'k', 'icp', { fetchPage: page, calls: 1 })
  assert.equal(p.calls, 1); assert.equal(r.confirmed, 5); assert.equal(r.notChecked, 7)
  const why = db.prepare("SELECT why FROM leads WHERE fit = ?").all(FIT_CAP).map(x => (x as { why: string }).why)
  assert.equal(why.length, 7)
  assert.ok(why.every(w => /not checked: this scan's spending limit had room for 1 fit check call\(s\) \(5 lead\(s\)\)/.test(w)), why[0])
  // no call paid for: nothing is sent and every lead is named as not checked
  const db0 = setup(3), p0 = yes()
  const r0 = await applyBuyerFitGate(db0, 'j', p0, 'k', 'icp', { fetchPage: page, calls: 0 })
  assert.equal(p0.calls, 0); assert.equal(r0.notChecked, 3); assert.ok(fits(db0).every(f => f === FIT_CAP))
})

test('buyerFitCalls: one call per BATCH_LEADS leads, none for none or a bad count', () => {
  assert.deepEqual([0, 1, 5, 6, 10, 11, 40].map(buyerFitCalls), [0, 1, 1, 2, 2, 3, 8])
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(buyerFitCalls(bad), 0, String(bad))
})

test('spend guard: each prepay pays exactly one post-finish call; one more than prepaid is refused, and each prepay is reserved against the limit', () => {
  const usd = buyerFitWorstCaseUsd('claude-sonnet-4-5')
  let running = true; const saved: number[] = []
  const g = new SpendGuard(1, 0)
  g.persist = v => { if (!running) throw new SpendRefused('ownership_lost'); saved.push(v) }
  g.prepay(usd); g.prepay(usd); g.prepay(usd)
  assert.equal(saved.length, 3, 'three separate reservations, each saved'); assert.ok(Math.abs(g.reservedUsd - 3 * usd) < 1e-12)
  running = false
  for (let k = 0; k < 3; k++) { g.reserveUsd(usd * 0.7); g.settle(-usd * 0.1) }
  assert.throws(() => g.reserveUsd(usd * 0.1), (e: unknown) => e instanceof SpendRefused && e.reason === 'ownership_lost', 'a fourth call was never paid for')
  assert.ok(Math.abs(g.reservedUsd - 3 * usd) < 1e-12, 'the saved total over-counts, never under')
  // prepays stop at the limit: a limit with room for two calls takes two, and the third is refused without latching the guard
  const h = new SpendGuard(usd * 2.5, 0)
  h.prepay(usd); h.prepay(usd)
  assert.throws(() => h.prepay(usd), (e: unknown) => e instanceof SpendRefused)
  assert.equal(h.refused, false)
  // a call larger than one prepaid call takes the normal path (two prepays never merge into one larger call)
  const m = new SpendGuard(1, 0); m.prepay(usd); m.prepay(usd)
  m.persist = () => { throw new SpendRefused('ownership_lost') }
  assert.throws(() => m.reserveUsd(usd * 1.5), (e: unknown) => e instanceof SpendRefused)
})

test('the estimate counts buyer-fit calls the way the runner reserves them (one per BUYER_FIT_LEADS_PER_CALL hiring leads)', () => {
  const e = estimateRun({ budget: null, payer: 'you', hiringRequest: true } as never)
  const row = e.rows.find(r => r.id === 'buyer_fit')!
  assert.ok(row.units.max > 1, JSON.stringify(row.units))
  assert.match(row.note ?? '', /one call per 5 hiring leads graded 4\+, each reserved under the limit before it runs/)
})
