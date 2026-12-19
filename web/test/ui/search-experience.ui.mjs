// Isolated real browser, route, session, read model and database. Synthetic stored
// leads exercise display only. There are no provider requests or outreach actions.
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { loadPlaywright, startServer, newContext } from '../smoke/harness.mjs'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'

const { chromium } = loadPlaywright()
const at = Math.floor(Date.now() / 1000) - 45
const srv = await startServer({ prepare(file) {
  const db = new Database(file)
  try {
    migrateAllSqlite(db)
    const icp = { summary: 'Local design companies', who: [], industries: ['Design'], sizes: [], where: [], signals: [], exclude: [],
      lookalike: { v: 1, f: [{ d: 'i', t: 'design', display: 'Design', n: 4, x: 2.5 }],
        p: 5, q: 6, h: { p: .8, b: .4, n: 6 }, k: { c: 'aaaaa', x: '', n: '' } } }
    for (const key of ['a', 'b']) {
      const id = key.repeat(24)
      db.prepare(`INSERT INTO scan_jobs(id,user_id,business_name,industry,location,query,icp,created_at,search_accepted_at)
        VALUES (?, 'smoke-user','Local studio','Design','Local','Find design companies',?,?,?)`)
        .run(id, JSON.stringify(icp), at, at)
      db.prepare("UPDATE scan_jobs SET status='running', claimed_at=?, attempts=1 WHERE id=?").run(at + 2, id)
      const day = new Date((at - 86400) * 1000).toISOString().slice(0, 10)
      db.prepare(`INSERT INTO leads(id,scan_job_id,company,source_kind,signal,source_url,event_date,created_at,fit,intent)
        VALUES (?, ?, 'Example Design', 'discover', 'Design studio asking for a service', 'https://buyer.example.test/request', ?, ?, 4, 3)`)
        .run(id, id, day, at + 20)
      db.prepare(`INSERT INTO lead_enrichments(id,tenant_id,lead_id,connector,kind,value,source_url,source_date,retrieved_at)
        VALUES (?, 'smoke-user', ?, 'discover','request_reply','Reply to this public request','https://buyer.example.test/request',?,?)`)
        .run('reply-' + key, id, day, at + 21)
      db.prepare("UPDATE scan_jobs SET status='done', claimed_at=NULL, finished_at=? WHERE id=?").run(at + 25, id)
    }
  } finally { db.close() }
} })
const browser = await chromium.launch()
const db = new Database(srv.dbPath, { readonly: true })
try {
  for (const [key, width] of [['a',1280], ['b',390]]) {
    const id = key.repeat(24)
    const ctx = await newContext(browser, srv)
    const page = await ctx.newPage()
    page.setDefaultTimeout(15000)
    await page.setViewportSize({ width, height: 844 })
    const views = []
    page.on('response', r => {
      if (new URL(r.url()).pathname !== '/api/track') return
      const body = r.request().postDataJSON()
      if (body?.event === 'search_view') views.push({ status: r.status(), body })
    })
    const read = () => db.prepare('SELECT search_claimed_at,search_saved_at,search_viewed_at,search_shown_at,search_ready_at FROM scan_jobs WHERE id=?').get(id)
    try {
      assert.equal(read().search_shown_at, null)
      await page.goto(srv.base + '/app/leads?job_id=' + id + '&passive=1')
      const row = page.getByTestId('leads-row').first()
      await row.waitFor()
      const trait = row.getByTestId('lookalike-inline').filter({ visible: true })
      assert.match(await trait.innerText(), /Design/)
      await row.getByTestId('open-lead').click()
      const details = page.getByTestId('lookalike-fit').filter({ visible: true }).first()
      await details.waitFor()
      assert.match(await details.innerText(), /4 of 5 customers/)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
      for (let i = 0; i < 30 && !read().search_ready_at; i++) await page.waitForTimeout(100)
      const m = read()
      assert.equal(m.search_claimed_at, at + 2)
      assert.equal(m.search_saved_at, at + 20)
      assert.ok(m.search_viewed_at >= m.search_saved_at && m.search_shown_at >= m.search_viewed_at)
      assert.ok(m.search_ready_at >= m.search_shown_at)
      assert.ok(views.some(v => v.body.phase === 'ready'))
      for (const v of views) {
        assert.equal(v.status, 204)
        assert.deepEqual(Object.keys(v.body).sort(), ['event','job_id','phase'])
        assert.equal(v.body.job_id, id)
      }
      console.log('PASS', width, 'fit, evidence, no overflow, saved, shown and Ready')
    } catch (error) {
      console.error('stage', width, read(), views.map(v => [v.body.phase, v.status]), (await page.locator('body').innerText()).slice(0,360))
      throw error
    } finally { await ctx.close() }
  }
} finally { db.close(); await browser.close(); srv.stop() }
