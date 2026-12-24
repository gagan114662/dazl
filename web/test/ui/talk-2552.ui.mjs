// #2552 (owner: "users just talk to Dazl. Conversation is the product."): signed-in Home as one conversation, in a real
// browser on the production build. NOT part of `npm test`. The conversation is #2591 row 4 (chat and voice), off by
// default until its check passes: one server runs with DAZL_TALK_ENABLED=1, a second one without it.
// Run:  cd web && npm run build && node test/ui/talk-2552.ui.mjs   (SHOTS=<dir> saves desktop and mobile screenshots)
// Throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call answered from a stub in the browser: no
// model call, no search, no draft written, nothing sent. It proves, by what the page shows and what it posts:
//   1. a new account stays on Home: one conversation box that greets it and links to the website setup; a sentence with
//      no offer is asked what it sells and starts nothing, and saying it starts the search with that offer;
//   2. for a returning account a sentence starts the search with the saved offer; the first listed companies appear within
//      seconds, then each lead with its reason, date, contact (or that none is found) and source, then one closing line;
//   3. "why this one?" answers from the lead itself with no model call; "write to ..." shows the draft; "send it" with no
//      draft on screen sends nothing; "send it" with the draft on screen, confirmed by the route, approves and sends that
//      draft's words, in order; a send reading the route did not confirm ("not yet" misread as send) sends nothing;
//   4. "only Ontario" sends the current search and the leads on screen with the message, and starts the changed search;
//      a change asked for while that search runs waits for it to end and then starts (the search route runs one at a time);
//   6. (review of #2552) a draft stops being the one "send it" means once another lead is written to; a send reading is
//      acted on alone only when the route confirmed it and it comes right after the draft, otherwise the draft is shown
//      again with its button; the draft shows the footer the send adds; a long company name never blocks the conversation;
//   5. no reply carries a record id or an internal word; the thread comes back after a reload, and never for another
//      workspace or person.
//   0. with the flag off, Home is the search box it was and no message goes to POST /api/talk;
//   7. (#2591 row 4, voice) spoken words land in the box in the person's own language and go only when Send is pressed; a
//      blocked microphone says so; a browser without speech recognition shows no microphone;
//   8. (review of #2618) a workspace switched in another tab leaves this tab with that workspace's offer and thread: a
//      search started there goes with the new workspace's offer, never the old one's;
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pickUiPort } from '../helpers/ui-port.mjs'
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(dir, 'package.json'))
const notRun = reason => { console.log(`NOT RUN${process.env.SMOKE_ALLOW_SKIP === '1' ? ' (allowed by SMOKE_ALLOW_SKIP=1)' : ''}: ${reason}`); process.exit(process.env.SMOKE_ALLOW_SKIP === '1' ? 0 : 2) }
let chromium
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const Database = require('better-sqlite3'); const { createHash, randomBytes } = require('crypto')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-talk-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','owner@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
async function serve(flag, taken) {
  let port = pickUiPort(); while (port === taken) port = pickUiPort()
  const at = `http://127.0.0.1:${port}`
  const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', ...flag, NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
  for (let i = 0; i < 150; i++) { try { await fetch(at + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }
  return { srv, at }
}
const on = await serve({ DAZL_TALK_ENABLED: '1' }); const base = on.at
const off = await serve({}, Number(new URL(base).port))

// The longest company name POST /api/talk takes (lib/talk/limits.ts); the stub below refuses a longer one, as the route does.
const COMPANY_MAX = Number(readFileSync(path.join(dir, 'lib/talk/limits.ts'), 'utf8').match(/TALK_COMPANY_MAX = (\d+)/)[1])
const SAVED = 'Walk-in cooler repair for restaurants'
const OTTAWA = 'restaurants in Ottawa opening a second location'
const ONTARIO = 'restaurants in Ontario opening a second location'
const PATIO = 'restaurants in Ontario with a patio opening a second location'
const J1 = 'a'.repeat(24), J2 = 'b'.repeat(24), J3 = 'c'.repeat(24)
const L1 = '1'.repeat(24), L2 = '2'.repeat(24), L3 = '3'.repeat(24), L4 = '4'.repeat(24)
// A company's whole public page title as its name: longer than the conversation sends, so the page cuts it.
const LONG = 'The Valley Heritage Mill Restaurant, Banquet Hall, Bakery and Catering Company, serving weddings, conferences and family gatherings since 1952'
// Fictional companies on reserved .example domains; a company inbox, never a person's.
const lead = (id, company, host, o = {}) => ({ id, name: '', company, contact: null, signal: `${company} is opening a second location`, source_url: `https://${host}/news/second-location`, score: 70, evidence_excerpt: `${company} is opening its second location this spring, with a larger kitchen.`, event_date: null, date_status: null, confidence: 80, review_reason: null, company_domain: host, human_confirmed_at: null, human_confirmed_from: null, fit: 8, intent: 7, action: 6, why: 'A second kitchen needs cold storage installed and serviced.', signals: null, icp_match: null, quarantined_at: null, ...o })
const LEADS = [
  lead(L1, 'Larkmoor Bistro', 'larkmoorbistro.example'),
  lead(L2, 'Fennick Noodle House', 'fennicknoodles.example', { contact: 'hello@fennicknoodles.example', event_date: '2026-11-30', day_verified: true }),
  lead(L3, 'Ostrel Grill', 'ostrelgrill.example', { review_reason: 'quote_unconfirmed' }),
  lead(L4, LONG, 'valleyheritagemill.example'),
]
const COMPANY = (n, name, city) => ({ id: `c${n}`, name, category: 'restaurant', website: `https://${name.toLowerCase().replace(/[^a-z]+/g, '')}.example`, own_site: true, listed_email: null, listed_phone: n % 2 ? '+1 613 555 01' + String(n).padStart(2, '0') : null, address: null, city, region: 'CA-ON', country: 'CA', locations: 1, sources: ['overture'] })
const COMPANIES = ['Larkmoor Bistro', 'Fennick Noodle House', 'Ostrel Grill', 'Quenby Table', 'Varrow Diner', 'Tamsett Kitchen'].map((n, i) => COMPANY(i + 1, n, 'Ottawa'))
const DRAFT = { id: 'm1', lead_id: L2, to_email: 'hello@fennicknoodles.example', subject: 'Cold storage for your second kitchen', body: 'Hello,\n\nCongratulations on the second location. We repair and service walk-in coolers for restaurants.\n\nWould a short call next week help?', send_footer: 'Cold Line Service\n100 Example Road, Ottawa, ON\nTo stop these emails, reply "unsubscribe".', status: 'draft', draft_revision: 3 }

const shots = process.env.SHOTS
const b = await chromium.launch(process.env.DAZL_UI_CHROMIUM ? { executablePath: process.env.DAZL_UI_CHROMIUM } : {})
const failures = []
async function scene(name, { sells, tenant = 't1', actor = 'u1', width = 1280, height = 900, at = base, init }, run) {
  const ctx = await b.newContext({ viewport: { width, height } })
  if (init) await ctx.addInitScript(...init)
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: at }])
  const s = { sells, tenant, actor, talk: [], scans: [], jobs: [], drafts: [], reviews: [], status: {}, message: { ...DRAFT }, mailbox: true }
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const p = u.pathname; const m = req.method()
    if (u.origin !== at) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    const body = m === 'POST' ? JSON.parse(req.postData() || 'null') : null
    if (p === '/api/settings/profile') return json({ business_name: 'Cold Line Service', sells: s.sells, website: '', buyer: null })
    if (p === '/api/workspace') return json({ current: { tenant_id: s.tenant, role: 'owner' }, you: { id: s.actor, email: 'owner@example.test' }, workspaces: [] })
    if (p === '/api/usage') return json({ plan: 'free', billing_available: false, has_key: false, trial: null })
    if (p === '/api/auth/email') return json({ email: 'owner@example.test', name: '' })
    if (p === '/api/home/results') return json({ window_days: 30, since: 0, reply_reading: false, tiles: { leads: 0, contacted: 0, replied: null, interested: null }, by_signal: [], companies: 0, unnamed_leads: 0, latest_leads: [], latest_replies: [] })
    if (p === '/api/home/ready') return json({ window_days: 30, ready: 0, judged: 0, scans_checked: 0, scans_in_window: 0, capped: false, leads_checked: 0, leads_in_window: 0, scans: [], held: [], companies: [] })
    if (p === '/api/scan/jobs') return json({ jobs: [], totals: { searches: 0, finished: 0 } })
    if (p === '/api/talk' && m === 'POST') {
      s.talk.push(body)
      if (body.leads?.some(n => n.length > COMPANY_MAX)) return json({ error: 'Bad request' }, 400)
      return json({ turn: s.answer(body) })
    }
    if (p === '/api/scan' && m === 'POST') {
      s.scans.push(body)
      // One search at a time, as the search route refuses a second while one runs.
      if (s.jobs.some(j => (s.status[j] ?? 0) < 3)) return json({ error: 'scan_active', message: 'A scan is still running or finishing. Wait for it to end before starting another.' }, 409)
      if (body.offer && body.offer !== s.sells) s.sells = body.offer
      const job = [J1, J2, J3][s.jobs.length]; s.jobs.push(job)
      return json({ job_id: job }, 202)
    }
    const job = u.searchParams.get('job_id')
    if (p === '/api/scan/status') { s.status[job] = (s.status[job] ?? 0) + 1; return json({ status: s.status[job] >= 3 ? 'done' : 'running' }) }
    if (p === '/api/scan/companies') return json({ list: { id: 'l1', release: '2026-11', total: 412, kept: 412, with_website: 300, with_email: 120, more: false, places: ['Ottawa, ON'], kinds: ['restaurant'] }, running: true, offset: 0, page_size: 50, attribution: 'Overture Maps Foundation, overturemaps.org', companies: COMPANIES, state: 'ok' })
    if (p === '/api/leads') return json({ job_id: job, status: 'running', leads: (s.status[job] ?? 0) >= 2 ? LEADS : [] })
    if (p === '/api/outreach' && m === 'POST') { s.drafts.push(body); return json({ id: s.message.id }, 201) }
    if (p === '/api/outreach' && m === 'GET') return json({ messages: [s.message], mailbox_ready: s.mailbox })
    if (p === '/api/outreach/m1' && m === 'POST') {
      s.reviews.push(`${body.action}:${body.words_rev}`)
      if (body.action === 'approve') { s.message = { ...s.message, status: 'approved' }; return json({ ok: true }) }
      if (body.action === 'send') { s.message = { ...s.message, status: 'sent' }; return json({ result: 'sent' }) }
    }
    return json({}, 404)
  })
  const page = await ctx.newPage()
  const log = page.getByTestId('talk-log')
  const shot = async n => { if (shots) { await page.waitForTimeout(300); await page.screenshot({ path: path.join(shots, `${n}.png`) }) } }
  // Sends one message and waits for a NEW line holding `until`: a reply said before does not count.
  const say = async (text, until) => {
    const seen = until ? await log.getByText(until, { exact: false }).count() : 0
    await page.locator('#app-search-query').fill(text); await page.locator('#app-search-query').press('Enter')
    for (let t = Date.now(); until && await log.getByText(until, { exact: false }).count() <= seen;) {
      if (Date.now() - t > 15000) throw new Error(`no new reply "${until}" after "${text}"`)
      await page.waitForTimeout(100)
    }
  }
  try { await run({ page, log, s, shot, say }) } catch (e) { failures.push(`${name}: ${e.stack ?? e.message}`) }
  await ctx.close()
}

const INTERNAL = /\b[0-9a-f]{24}\b|\b[a-z]+_[a-z_]+\b|\bICP\b|\bscan\b|\bjob\b/

// 0. #2591 row 4, off by default: without the flag Home is the search box it was, and a search starts from its button.
await scene('flag off', { sells: SAVED, at: off.at }, async ({ page, s }) => {
  await page.goto(off.at + '/app', { waitUntil: 'networkidle' })
  await page.getByTestId('app-search-start').waitFor()
  assert.equal(await page.getByTestId('talk-log').count(), 0, 'no conversation without the flag')
  await page.locator('#app-search-query').fill(OTTAWA)
  await page.getByRole('button', { name: 'Start search' }).click()
  await page.waitForURL(u => u.pathname === '/app/leads')
  assert.deepEqual(s.scans, [{ offer: SAVED, query: OTTAWA }])
  assert.equal(s.talk.length, 0, 'no message went to POST /api/talk')
})

// 1. A new account: Home is the conversation, not a redirect to the setup page.
await scene('new account', { sells: '' }, async ({ page, log, s, shot, say }) => {
  s.answer = body => body.message.startsWith('Find')
    ? { do: 'search', query: OTTAWA, sells: null }
    : { do: 'search', query: body.search ?? OTTAWA, sells: 'Walk-in cooler repair' }
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  assert.equal(new URL(page.url()).pathname, '/app', 'a new account stays on Home')
  await log.getByText('Tell me what you sell and who you want to reach.', { exact: false }).waitFor()
  assert.equal(await log.getByRole('link', { name: 'Start from your website instead' }).getAttribute('href'), '/app/welcome')
  assert.equal(await page.getByRole('textbox', { name: 'Who do you want to reach?' }).count(), 1)
  await shot('after-home-new-desktop')
  await say('Find restaurants in Ottawa opening a second location', 'First, tell me in a few words what you sell.')
  assert.equal(s.scans.length, 0, 'no offer: nothing started')
  await say('I repair walk-in coolers', 'I am looking for: restaurants in Ottawa opening a second location.')
  assert.equal(s.talk[1].search, OTTAWA, 'the request waiting for an offer goes with the answer')
  assert.deepEqual(s.scans, [{ offer: 'Walk-in cooler repair', query: OTTAWA }])
  await page.getByText('Selling · Walk-in cooler repair').waitFor()
  assert.ok(await log.getByText('Tell me what you sell and who you want to reach.', { exact: false }).isVisible(), 'the greeting stays above the answer')
  await shot('after-new-search-started-desktop')
})

// 2-5. A returning account.
await scene('returning account', { sells: SAVED }, async ({ page, log, s, shot, say }) => {
  s.answer = body => /only ontario/i.test(body.message) ? { do: 'search', query: ONTARIO, sells: null }
    : /patio/i.test(body.message) ? { do: 'search', query: PATIO, sells: null }
    // As POST /api/talk answers (lib/talk/turn.ts): a send reading is confirmed only by the second reading, here for the
    // bare command with a draft on screen; "not yet" stands for a reply the first reading took as send.
    : /^send/i.test(body.message) || body.message === 'not yet' ? { do: 'send', confirmed: body.draft && body.message === 'send it' }
    : /^write/i.test(body.message) ? { do: 'draft', lead: 2 }
    : { do: 'search', query: OTTAWA, sells: null }
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  assert.equal(await log.count(), 0, 'a returning account starts with the question and the box only')
  await page.getByText(`Selling · ${SAVED}`).waitFor()
  await shot('after-home-returning-desktop')
  const sent = Date.now()
  await say('Restaurants in Ottawa opening a second location', '412 companies fit in Ottawa, ON.')
  const firstCompanies = Date.now() - sent
  assert.ok(firstCompanies < 5000, `the first companies appear within seconds (${firstCompanies} ms)`)
  assert.deepEqual(s.scans, [{ offer: SAVED, query: OTTAWA }])
  for (const n of ['Larkmoor Bistro', 'Quenby Table', 'Varrow Diner']) await log.getByText(n).first().waitFor()
  assert.equal(await log.getByText('Tamsett Kitchen').count(), 0, 'five companies, not the whole list')
  assert.match(await log.locator('li.talk-dazl', { has: page.locator('.talk-companies') }).innerText(), /Business listings: Overture Maps Foundation, overturemaps\.org, release 2026-11\.[\s\S]*OpenStreetMap contributors/, 'the listings are credited as on Leads')
  await log.getByText('I found companies with a reason to reach out:').waitFor({ timeout: 15000 })
  const leads = log.locator('.talk-leads > li')
  assert.equal(await leads.count(), 3, 'the lead kept for a closer look is not listed as ready')
  assert.match(await leads.nth(0).innerText(), /Larkmoor Bistro[\s\S]*A second kitchen needs cold storage[\s\S]*No dated source · No contact found yet · larkmoorbistro\.example/)
  assert.match(await leads.nth(1).innerText(), /Fennick Noodle House[\s\S]*Date seen on the source page: 30 Nov 2026 · hello@fennicknoodles\.example · fennicknoodles\.example/)
  await log.getByText('That is everything for this search.', { exact: false }).waitFor({ timeout: 15000 })
  await log.getByText('Leads also has 1 company that needs a closer look before you reach out.').waitFor()
  await shot('after-search-results-desktop')

  const talked = s.talk.length
  await leads.nth(0).getByRole('button', { name: 'Why this one?' }).click()
  await log.getByText('larkmoorbistro.example says:', { exact: false }).waitFor()
  assert.match(await log.locator('li.talk-dazl').last().innerText(), /No dated source\. I have not found a contact for it yet\./)
  assert.equal(s.talk.length, talked, 'the button answers from the lead itself, with no model call')

  await say('send it', 'There is no email on screen to send yet.')
  assert.deepEqual(s.reviews, [], 'no draft on screen: nothing approved or sent')

  await leads.nth(0).getByRole('button', { name: 'Write to them' }).click()
  await log.getByText('I cannot write to Larkmoor Bistro yet. No published email address to draft to yet.').waitFor()
  assert.deepEqual(s.drafts, [], 'a lead with no address is not drafted')

  await say('write to Fennick Noodle House', 'Here is a draft to hello@fennicknoodles.example.')
  assert.deepEqual(s.drafts, [{ lead_id: L2 }])
  assert.match(await log.locator('.talk-draft').last().innerText(), /To hello@fennicknoodles\.example[\s\S]*Cold storage for your second kitchen[\s\S]*Would a short call next week help\?[\s\S]*Added when it is sent:[\s\S]*100 Example Road, Ottawa, ON/)
  assert.deepEqual(s.reviews, [], 'a draft on screen is not sent until they say so')
  await shot('after-draft-desktop')
  await leads.nth(0).getByRole('button', { name: 'Write to them' }).click()
  await log.getByText('I cannot write to Larkmoor Bistro yet.', { exact: false }).nth(1).waitFor()
  await say('send it', 'There is no email on screen to send yet.')
  assert.deepEqual(s.reviews, [], 'writing to another lead puts the earlier draft away: "send it" no longer sends it')

  await say('write to Fennick Noodle House', 'Here is a draft to hello@fennicknoodles.example.')
  // Review of #2618 (XHawk, High): a reply like "not yet" that the model reads as send must not mail the draft.
  await say('not yet', 'To send this email to hello@fennicknoodles.example, press Send it below.')
  assert.deepEqual(s.reviews, [], 'a send reading the route did not confirm is not approval: nothing approved or sent')
  await say('send it to Fennick Noodle House', 'To send this email to hello@fennicknoodles.example, press Send it below.')
  assert.deepEqual(s.reviews, [], 'a send message that names a lead is not acted on alone: the draft is shown with its button')
  const draft = log.locator('.talk-draft').last()
  await say('send it', 'Sent to hello@fennicknoodles.example.')
  assert.deepEqual(s.reviews, ['approve:3', 'send:3'], 'the shown words are approved, then sent')
  assert.equal(await draft.getByRole('button', { name: 'Send it' }).count(), 0, 'a sent draft offers no second send')

  await say('only Ontario', `I am looking for: ${ONTARIO}.`)
  const refine = s.talk.at(-1)
  assert.equal(refine.search, OTTAWA)
  assert.deepEqual(refine.leads, ['Larkmoor Bistro', 'Fennick Noodle House', LONG.slice(0, COMPANY_MAX)], 'a long name is sent cut, never refused')
  assert.deepEqual(s.scans.at(-1), { offer: SAVED, query: ONTARIO })

  await say('and only ones with a patio', 'One search runs at a time. I will look for this as soon as the current one ends:')
  assert.equal(s.talk.at(-1).search, ONTARIO, 'the change is made to the search that runs now')
  assert.equal(s.jobs.length, 2, 'the change waits while the search runs')
  await log.getByText(`I am looking for: ${PATIO}.`).waitFor({ timeout: 20000 })
  assert.deepEqual(s.scans.at(-1), { offer: SAVED, query: PATIO })
  assert.equal(s.jobs.length, 3, 'it starts once the running search ended')

  const text = await log.innerText()
  assert.doesNotMatch(text, INTERNAL, 'no record id or internal word in the conversation')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => window.scrollTo(0, 0))
  const send = await page.getByRole('button', { name: 'Send' }).boundingBox()
  assert.ok(send && send.y + send.height <= 844, `on a phone a long conversation leaves Send on screen (its bottom at ${send && send.y + send.height}px of 844)`)
  await shot('after-conversation-mobile')
  await page.setViewportSize({ width: 1280, height: 900 })

  await page.reload({ waitUntil: 'networkidle' })
  await log.getByText(`I am looking for: ${ONTARIO}.`).waitFor()
  assert.ok(await log.getByText('Sent to hello@fennicknoodles.example.').isVisible(), 'the thread comes back after a reload')
  s.tenant = 't2'
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await log.count(), 0, 'another workspace on the same tab never reads this thread')
  s.tenant = 't1'; s.actor = 'u2'
  await page.reload({ waitUntil: 'networkidle' })
  assert.equal(await log.count(), 0, 'nor another person in the same workspace')
})

// 7. #2591 row 4, voice. The browser's recognizer needs a microphone and its maker's speech service, so a stand-in takes
// its place under both names Chromium answers to: each start() hears the next queued utterance (or error) after `ms`, as
// the real one answers after a pause.
function recognizer(queue) {
  window.__voice = { queue, langs: [] }
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    start() {
      window.__voice.langs.push(this.lang)
      const next = window.__voice.queue.shift()
      setTimeout(() => { if (next.error) this.onerror?.({ error: next.error }); else this.onresult?.({ results: [[{ transcript: next.words }]] }); this.onend?.() }, next.ms)
    }
    stop() {}
    abort() {}
  }
}
const SPOKEN = 'Restaurants in Ottawa opening a second location'
await scene('voice', { sells: SAVED, init: [recognizer, [{ words: SPOKEN, ms: 1500 }, { error: 'not-allowed', ms: 50 }]] }, async ({ page, s, shot }) => {
  s.answer = () => ({ do: 'search', query: OTTAWA, sells: null })
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  await page.getByText(`Selling · ${SAVED}`).waitFor()
  const box = page.locator('#app-search-query')
  // The page's clock is held from here, so "nothing is sent until Send" is checked over minutes, not one instant.
  await page.clock.install()
  await page.getByRole('button', { name: 'Speak your message' }).click()
  await page.getByTestId('voice-status').getByText('Listening.', { exact: false }).waitFor()
  await page.getByRole('button', { name: 'Stop listening' }).waitFor()
  await shot('after-voice-listening-desktop')
  await page.clock.runFor(1500)
  for (let t = Date.now(); await box.inputValue() !== SPOKEN;) { if (Date.now() - t > 15000) throw new Error('the spoken words never reached the box'); await page.waitForTimeout(50) }
  const [lang, browser] = await page.evaluate(() => [window.__voice.langs[0], navigator.language])
  assert.equal(lang, browser, 'it listens in the browser\'s own language')
  await page.clock.runFor(120000)
  assert.equal(s.talk.length, 0, 'two minutes after speaking, nothing has been sent')
  assert.equal(await box.inputValue(), SPOKEN, 'the words still wait in the box')
  await page.clock.resume()
  await page.getByRole('button', { name: 'Speak your message' }).waitFor()
  await shot('after-voice-heard-desktop')
  await page.getByRole('button', { name: 'Send' }).click()
  for (let t = Date.now(); !s.talk.length;) { if (Date.now() - t > 15000) throw new Error('Send did not send'); await page.waitForTimeout(100) }
  assert.equal(s.talk[0].message, SPOKEN, 'Send sends the spoken words as they stood in the box')
  await page.getByText(`I am looking for: ${OTTAWA}.`).waitFor()
  await box.fill('only Ontario')
  await page.getByRole('button', { name: 'Speak your message' }).click()
  await page.getByTestId('voice-status').getByText('The microphone is blocked for this site. Allow it in your browser, or type your message.').waitFor()
  assert.equal(await box.inputValue(), 'only Ontario', 'a blocked microphone leaves the typed words alone')
  assert.equal(s.talk.length, 1)
})
// 8. Review of #2618 (XHawk, High): another tab switched the session to a second workspace. This tab must not keep
// showing, or search with, the first workspace's offer: the search route would save that offer into the second one.
const OTHER = 'Commercial oven servicing for bakeries'
await scene('workspace switched in another tab', { sells: SAVED }, async ({ page, log, s, say }) => {
  s.answer = body => body.search || /bakeries/i.test(body.message) ? { do: 'search', query: 'bakeries in Halifax', sells: null } : { do: 'say', text: 'Which place should I look in?' }
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  await page.getByText(`Selling · ${SAVED}`).waitFor()
  await say('Restaurants opening a second location', 'Which place should I look in?')
  s.tenant = 't2'; s.sells = OTHER
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.getByText(`Selling · ${OTHER}`).waitFor({ timeout: 15000 })
  assert.equal(await page.getByText(`Selling · ${SAVED}`).count(), 0, 'the first workspace\'s offer is no longer shown')
  assert.equal(await log.count(), 0, 'nor its thread')
  await say('Bakeries in Halifax', 'I am looking for: bakeries in Halifax.')
  assert.deepEqual(s.scans, [{ offer: OTHER, query: 'bakeries in Halifax' }], 'the search goes with the second workspace\'s own offer')
})
await scene('no voice', { sells: SAVED, init: [() => { for (const k of ['SpeechRecognition', 'webkitSpeechRecognition']) Object.defineProperty(window, k, { value: undefined, configurable: true }) }] }, async ({ page }) => {
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  await page.getByText(`Selling · ${SAVED}`).waitFor()
  assert.equal(await page.getByRole('button', { name: 'Send' }).count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Speak your message' }).count(), 0, 'no microphone where the browser cannot listen')
})

await b.close(); on.srv.kill(); off.srv.kill(); rmSync(tmp, { recursive: true, force: true })
if (failures.length) { console.error(failures.join('\n\n')); process.exit(1) }
console.log('talk UI check passed')
