// usage: node shoot.cjs <outdir> [only-substring]
const { chromium } = require('/home/ubuntu/.hermes/cache/scratch/dazl-buyer-home-20261211/ui-tools/node_modules/playwright-core')
const path = require('path'); const fs = require('fs')
const out = process.argv[2]; const only = process.argv[3] || ''
const base = 'http://127.0.0.1:43500'; const token = 'ab' + '0'.repeat(62)
const JOB = 'b'.repeat(24)
const ICP = { summary: 'Growing independent firms', who: ['Owner'], industries: [], sizes: [], where: [], signals: ['new location'], exclude: [] }
const lead = (id, company, over = {}) => ({ id, name: '', company, contact: null, signal: `${company} opened a second office and is expanding its front-desk team across both locations this quarter`, source_url: `https://www.news.example/${id.slice(0, 4)}`, score: 70, evidence_excerpt: `${company} opened a second office`, event_date: '2026-10-01', date_status: 'unverified', confidence: 80, review_reason: null, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 3, action: 3, why: `${company} matches what you described.`, signals: null, icp_match: null, enrichments: [], events: [], ...over })
const person = (v, site) => ({ connector: 'discover', kind: 'person', value: v, label: null, source_url: `https://${site}/team`, source_date: '2026-10-20', confidence: null })
const li = (slug, site) => ({ connector: 'discover', kind: 'linkedin', value: `https://www.linkedin.com/in/${slug}`, label: 'linked from a public page', source_url: `https://${site}/team`, source_date: '2026-10-20', confidence: null })
const disc = { source_kind: 'discover', why: 'They announced a second office this quarter and match what you described.' }
const LEADS = [
  lead('a'.repeat(24), 'Bright Harbor Partners', { ...disc, enrichments: [person('Dana Ruiz, Managing Partner', 'brightharbor.example'), li('dana-ruiz', 'brightharbor.example')] }),
  lead('c'.repeat(24), 'Lakeside Works', { ...disc, enrichments: [person('Robin Vale, Executive Assistant', 'lakeside.example'), li('robin-vale', 'lakeside.example')] }),
  lead('d'.repeat(24), 'Old Town Collective With A Very Long Registered Name Limited', { ...disc, enrichments: [{ ...person('Morgan Hale', 'oldtown.example'), label: 'contact found, role not confirmed' }, li('morgan-hale', 'oldtown.example')] }),
  lead('e'.repeat(24), 'Pico Group', { ...disc, enrichments: [person('Alexandria Montgomery-Fitzgerald, Director of Operations and Procurement', 'pico.example')] }),
  lead('1'.repeat(24), 'Quiet Street Supply', { ...disc }),
  lead('f'.repeat(24), 'Northgate Studio', { review_reason: 'no_verified_buying_role_person' }),
]
const HELD = [{ id: '9'.repeat(24), company: 'Harbor Lane Co', source_url: 'https://www.news.example/h', signal: 'Opened a second office', event_date: '2026-10-01', hold_reason: 'no_verified_buying_role_person' }, { id: '8'.repeat(24), company: 'Mill Road Group', source_url: 'https://www.news.example/m', signal: null, event_date: null, hold_reason: 'company_domain_unconfirmed' }]
const pages = [
  ['landing', '/'], ['sign-up', '/sign-up'], ['sign-in', '/sign-in'], ['plans', '/plans'],
  ['welcome', '/app/welcome'], ['home', '/app'], ['leads-list', '/app/leads'], ['leads-table', `/app/leads?job_id=${JOB}&passive=1`],
  ['business', '/app/business'], ['outreach', '/app/outreach'], ['inbox', '/app/inbox'], ['follow-ups', '/app/follow-ups'],
  ['campaigns', '/app/campaigns'], ['settings', '/app/settings'], ['billing', '/app/billing'], ['connect-gmail', '/app/connect-gmail'],
  ['outcomes', '/app/outcomes'], ['plays', '/app/plays'],
]
;(async () => {
  fs.mkdirSync(out, { recursive: true })
  const b = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', args: ['--no-sandbox'] })
  const report = []
  for (const w of [1280, 1440, 390]) {
    const ctx = await b.newContext({ viewport: { width: w, height: w === 390 ? 844 : 900 } })
    await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
    await ctx.route('**/*', async route => {
      const u = new URL(route.request().url())
      if (u.origin !== base) return route.abort()
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (u.searchParams.get('job_id') === JOB || u.pathname.includes(JOB) || (route.request().headers().referer || '').includes(JOB)) {
        if (u.pathname === '/api/scan/status') return json({ status: 'done', lead_count: LEADS.length, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'Independent firms opening a new location' })
        if (u.pathname === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: LEADS, held: HELD })
        if (u.pathname === `/api/campaigns/${JOB}`) return json({ messages: [] })
        if (u.pathname === '/api/enrich/held') return json({ held: [] })
      }
      return route.continue()
    })
    for (const [name, url] of pages) {
      if (only && !name.includes(only)) continue
      const page = await ctx.newPage()
      const errs = []; page.on('pageerror', e => errs.push(String(e).slice(0, 150))); page.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)) })
      try {
        await page.goto(base + url, { waitUntil: 'networkidle', timeout: 90000 })
        await page.waitForTimeout(800)
        const m = await page.evaluate(() => {
          const vw = document.documentElement.clientWidth; const over = []
          for (const el of document.querySelectorAll('body *')) {
            const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue
            const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.position === 'fixed' && r.left >= vw) continue
            if (r.right > vw + 1 && el.children.length === 0) over.push(`${el.tagName}.${String(el.className).slice(0, 40)} "${(el.textContent || '').trim().slice(0, 30)}" right=${Math.round(r.right)}`)
          }
          const main = document.querySelector('main')
          const clipped = [...document.querySelectorAll('[data-testid=leads-table] td:last-child')].map(td => { const k = td.firstElementChild; return k ? `${(k.textContent || '').slice(0, 44)} | cell ${Math.round(td.clientWidth)} needs ${Math.round(k.scrollWidth + 24)} right ${Math.round(td.getBoundingClientRect().right)}` : '' })
          return { clipped, url: location.pathname + location.search, docOver: document.documentElement.scrollWidth - vw, mainOver: main ? main.scrollWidth - main.clientWidth : 0, over: over.slice(0, 6), text: document.body.innerText.slice(0, 6000) }
        })
        await page.screenshot({ path: path.join(out, `${name}-${w}.png`), fullPage: true })
        const raw = (m.text.match(/\b[a-z]+_[a-z_]+\b|\bjob[ _]?id\b|\bphase\b|[a-f0-9]{24}/gi) || []).slice(0, 8)
        report.push({ name, w, clipped: m.clipped, final: m.url, docOver: m.docOver, mainOver: m.mainOver, over: m.over, raw, errs })
        if (w === 1280) fs.writeFileSync(path.join(out, `${name}.txt`), m.text)
      } catch (e) { report.push({ name, w, error: String(e).slice(0, 200) }) }
      await page.close()
    }
    await ctx.close()
  }
  await b.close()
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 1))
  for (const r of report) console.log(JSON.stringify(r))
})()
