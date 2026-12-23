// Signed-in, production Next build, temporary account. Network is loopback-only, including on the server.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { loadPlaywright, startServer, newContext } from '../smoke/harness.mjs'

export async function checkHome(widths, exercise) {
  const { chromium } = loadPlaywright()
  const server = await startServer()
  let browser
  try {
    browser = await chromium.launch()
    for (const width of widths) {
      const ctx = await newContext(browser, server), page = await ctx.newPage()
      page.setDefaultTimeout(7500)
      await page.setViewportSize({ width, height: 850 })
      const writes = [], errors = []
      page.on('pageerror', e => errors.push(e.message))
      const profile = { sells: 'Online appointment software', website: '', skip_kinds: '' }
      const state = { profile, read: () => ({ json: profile }), save: null, scan: null }
      await page.route(server.base + '/api/**', async route => {
        const req = route.request(), path = new URL(req.url()).pathname
        // Home's conversation (#2552) asks POST /api/talk to read each message; here it answers as a server with no model,
        // so a first message is the search, as Home's box always was. Reading a message stores nothing, so it is not a write.
        if (path === '/api/talk') return route.fulfill({ status: 503, json: { error: 'no_model' } })
        if (req.method() !== 'GET') {
          const data = req.postDataJSON()
          writes.push({ method:req.method(), path, data })
          if (req.method() !== 'POST') return route.fulfill({ status:405, json:{error:'method_not_allowed'} })
          if (path === '/api/settings/profile' && state.save) return route.fulfill(await state.save(data))
          if (path === '/api/scan' && state.scan) return route.fulfill(await state.scan(data))
          return route.fulfill({ status: 403, json: { error: 'unexpected_write' } })
        }
        if (path === '/api/settings/profile') return route.fulfill(await state.read())
        if (path === '/api/home/results') return route.fulfill({ json: { since: 0, window_days: 30, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, latest_leads: [], latest_replies: [] } })
        if (path === '/api/home/ready') return route.fulfill({ json: { ready: 0, scans: [] } })
        if (path === '/api/scan/jobs') return route.fulfill({ json: { jobs: [] } })
        if (path === '/api/usage') return route.fulfill({ json: { plan: 'free', has_key: false, trial: { funded: true, remaining: 3, cap: 3 } } })
        return route.fulfill({ status: 404, json: { error: 'unavailable' } })
      })
      const shot = async name => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} fits ${width}`)
        if (process.env.SHOTS) await page.screenshot({path:join(process.env.SHOTS, `${name}-${width}.png`), fullPage:true})
      }
      const visit = (path = '/app') => page.goto(server.base + path, { waitUntil: 'networkidle' })
      try {
        await exercise({ page, width, visit, state, writes, shot })
        assert.deepEqual(errors, [], 'no browser exceptions')
        console.log('passed', width)
      } finally { await ctx.close() }
    }
  } finally { await browser?.close(); server.stop() }
}
