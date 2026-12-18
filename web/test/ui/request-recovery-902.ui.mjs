// #902. Mount the actual clients with local fixtures. No server, account, database or provider.
// Run with esbuild and Playwright on NODE_PATH. PW_CHROME can select an installed browser.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const { build } = require('esbuild')
const root = fileURLToPath(new URL('../../', import.meta.url))
const bundle = await build({
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import Social from '@/app/app/social/social-client'
    import Seo from '@/app/app/seo/seo-client'
    import Inbox from '@/app/app/inbox/inbox-client'
    const Page = { social: Social, seo: Seo, inbox: Inbox }[location.pathname.slice(1)]
    createRoot(document.querySelector('#app')).render(<Page />)
  ` },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', alias: { '@': root },
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'route-context', setup(builder) {
    builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' }))
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
      contents: 'export const useRouter = () => ({}), useSearchParams = () => new URLSearchParams()',
    }))
  } }],
})

const at = 1_800_000_000
const row = { gmail_id: 'g', thread_id: 't', from_email: 'buyer@example.test', excerpt: 'Thanks', classification: 'other',
  received_at: at, replies: 1, company: 'Example', lead_name: null, followups_sent: 0, stopped: null, unread: false, needs_owner: false }
const inbox = { available: true, consent_accepted: true, read_granted: true, account: 'me@example.test', booking_url: null,
  threads: [row], next_cursor: 'older', counts: { threads: 1, needs_owner: 0, unread: 0, unread_needs_owner: 0 } }
const thread = { id: 't', platform: 'reddit', url: 'https://thread.example', title: 'Any recommendations?', quote: 'What works?',
  query: 'outbound', date: null, draft: 'Original reply', draft_status: 'draft' }
const response = {
  '/api/replies': { queries: ['outbound'], platforms: { reddit: true, x: false }, consent: true, has_key: true, threads: [thread] },
  '/api/seo/brief': { briefs: [] }, '/api/seo/audit': { audits: [] }, '/api/seo/newsjack': { newsjacks: [] },
  '/api/seo/indexing': { config: { domain: 'seller.example', next_run_at: null }, keywords: ['existing'], results: [], allowance: { used: 0, limit: 10 } },
  '/api/outreach/inbox': inbox,
}
const malformed = {
  '/api/replies': { ...response['/api/replies'], threads: [null] },
  '/api/seo/brief': { briefs: [null] }, '/api/seo/audit': { audits: [{ results: {} }] }, '/api/seo/newsjack': { newsjacks: [{}] },
  '/api/seo/indexing': { ...response['/api/seo/indexing'], keywords: [{}] },
  '/api/outreach/inbox': { ...inbox, counts: {}, threads: [null] },
}
const failures = ['offline', 401, 403, 500, 'bad JSON', 'shape']
const fail = (route, mode, shape) => mode === 'offline' ? route.abort() : mode === 'bad JSON'
  ? route.fulfill({ contentType: 'application/json', body: '{' })
  : mode === 'shape' ? route.fulfill({ json: shape }) : route.fulfill({ status: mode, json: { error: 'Request declined.' } })
const browser = await chromium.launch(process.env.PW_CHROME ? { executablePath: process.env.PW_CHROME } : {})
try {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } })
    page.setDefaultTimeout(4000)
    const errors = [], writes = [], state = structuredClone(response)
    let failedRead, failedWrite, detail, older, hold
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url()), path = u.pathname
      if (u.origin !== 'http://fixture.test') return route.abort()
      if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div><script src="/app.js"></script>' })
      if (path === '/app.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text })
      if (req.method() === 'POST') {
        const body = req.postDataJSON()
        writes.push({ path, body })
        if (failedWrite) return fail(route, failedWrite, { unexpected: true })
        if (hold) { hold.sent.resolve(); await hold.release.promise }
        if (body.action === 'set_queries') {
          state[path].queries = body.queries
          return route.fulfill({ json: { ok: true, queries: body.queries } })
        }
        if (body.action === 'add') state[path].keywords.push(body.keyword)
        if (path === '/api/seo/brief') return route.fulfill({ json: { id: 'brief', topic: body.topic, brief: 'Brief text', created_at: at } })
        if (path === '/api/seo/newsjack') return route.fulfill({ json: { id: 'take', url: body.url, draft: 'Article', status: 'draft', title: 'Saved take', created_at: at } })
        if (path === '/api/seo/audit') return route.fulfill({ json: { domain: body.domain, fetched_at: at, checks: [] } })
        return route.fulfill({ json: { ok: true } })
      }
      if (u.searchParams.has('thread_id')) return detail ? fail(route, detail, { messages: [null] }) : route.fulfill({ json: { messages: [] } })
      if (u.searchParams.has('cursor')) return older ? fail(route, older, malformed[path]) : route.fulfill({ json: { ...inbox, threads: [], next_cursor: null } })
      if (failedRead && path in state) return fail(route, failedRead, malformed[path])
      return route.fulfill({ json: state[path] ?? { rows: [] } })
    })
    const btn = name => page.getByRole('button', { name, exact: true })
    const id = name => page.getByTestId(name)
    const goto = screen => page.goto('http://fixture.test/' + screen)
    // Reload each failed panel independently and check recovery without issuing any writes.
    for (const mode of failures) {
      for (const [screen, panels, ready] of [
        ['inbox', ['inbox-retry'], id('inbox-thread')],
        ['social', ['social-load-error'], id('thread-card')],
        ['seo', ['audit-load-error', 'brief-load-error', 'newsjack-load-error', 'indexing-load-error'], btn('Add keyword')],
      ]) {
        failedRead = mode
        await goto(screen)
        for (const panel of panels) await id(panel).waitFor()
        failedRead = null
        for (const panel of panels) await (panel === 'inbox-retry' ? id(panel) : id(panel).getByRole('button')).click()
        await ready.waitFor()
        for (const panel of panels) await id(panel).waitFor({ state: 'hidden' })
      }
    }
    await goto('inbox')
    detail = older = failures[0]
    await btn('View thread').click()
    for (const mode of failures) {
      await id('thread-error').waitFor()
      detail = failures[failures.indexOf(mode) + 1]
      await id('thread-error').getByRole('button').click()
      older = mode
      await id('inbox-more').click()
      await id('inbox-more-error').waitFor()
      assert.equal(await id('inbox-thread').count(), 1)
    }
    await id('thread-empty').waitFor()
    older = null
    await id('inbox-more').click()
    await id('inbox-more').waitFor({ state: 'hidden' })
    assert.equal(writes.length, 0)
    async function failedAction(label, error, check) {
      for (const mode of failures) {
        const before = writes.length
        failedWrite = mode
        await btn(label).click()
        await id(error).waitFor()
        await page.waitForFunction(name => [...document.querySelectorAll('button')].some(b => b.textContent === name && !b.disabled), label)
        const message = await id(error).innerText()
        assert.match(message, mode === 'offline' ? /connection/i : mode === 401 ? /sign in/i : mode === 403 ? /permission/i :
          mode === 500 ? /declined/i : error === 'audit-error' ? /response could not be read.*not known whether the audit finished/i :
          /unexpected response/i, label + ' ' + mode)
        await check()
        assert.equal(writes.length, before + 1)
      }
      failedWrite = null
    }
    async function failedInput(input, value, label, error) {
      await input.fill(value)
      await failedAction(label, error, async () => assert.equal(await input.inputValue(), value))
    }
    async function delayedEdit(input, next, label, expected) {
      hold = { sent: Promise.withResolvers(), release: Promise.withResolvers() }
      const action = await btn(label).elementHandle()
      await action.click()
      await hold.sent.promise
      assert.equal(await action.isDisabled(), true)
      await input.fill(next)
      hold.release.resolve()
      hold = null
      await expected.waitFor()
      assert.equal(await input.inputValue(), next)
    }
    await goto('social')
    const query = page.getByPlaceholder('outbound tool')
    await failedInput(query, 'solar installers', 'Add', 'social-message')
    await delayedEdit(query, 'solar tools', 'Add', btn('Remove search "solar installers"'))
    await failedAction('Check for new threads', 'social-message', async () => {
      assert.doesNotMatch(await id('social-message').innerText(), /Nothing new|undefined/)
    })
    for (const label of ['Reject', 'I posted it']) await failedAction(label, 'card-error', async () => {
      assert.equal(await id('thread-card').count(), 1)
      assert.equal(await id('draft-status').innerText(), 'Draft ready')
    })
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } })
      window.open = () => null
    })
    const beforeCopy = writes.length
    await btn('Approve').click()
    await id('card-error').filter({ hasText: 'Copy failed' }).waitFor()
    assert.equal(await id('draft-status').innerText(), 'Draft ready')
    assert.equal(writes.length, beforeCopy)
    await btn('Edit draft').click()
    const editor = page.getByRole('textbox', { name: 'Your reply' })
    await failedInput(editor, 'My edits', 'Save', 'card-error')
    await btn('Save').click()
    await id('draft-text').filter({ hasText: 'My edits' }).waitFor()
    await goto('seo')
    const keyword = page.getByPlaceholder('a keyword buyers search', { exact: false })
    const topic = page.getByPlaceholder('e.g. how to find', { exact: false })
    const link = page.getByPlaceholder('https://news-site.example/big-story')
    await failedInput(keyword, 'insulated homes', 'Add keyword', 'indexing-error')
    await failedAction('Check now', 'indexing-error', async () => {
      assert.equal(await page.getByText('existing', { exact: true }).count(), 1)
    })
    await delayedEdit(keyword, 'insulation', 'Add keyword', page.getByText('insulated homes', { exact: true }))
    await failedInput(topic, 'industry report', 'Draft brief', 'brief-error')
    await delayedEdit(topic, 'next topic', 'Draft brief', page.getByText('industry report', { exact: false }))
    await failedInput(link, 'https://article.example/one', 'Draft take', 'newsjack-error')
    await delayedEdit(link, 'https://article.example/two', 'Draft take', page.getByText('Saved take', { exact: false }))
    state['/api/seo/newsjack'].newsjacks = [{ id: 'take', url: 'https://article.example/one', draft: 'Article', status: 'draft', title: 'Saved take', created_at: at }]
    await failedAction('Approve', 'newsjack-error', async () => {
      assert.equal(await btn('Copy to clipboard').count(), 0)
    })
    await failedInput(page.getByPlaceholder('yourdomain.com').first(), 'site.example', 'Run audit', 'audit-error')
    await btn('Run audit').click()
    await page.getByText('site.example', { exact: true }).waitFor()
    assert.deepEqual(errors, [])
    console.log('#902 recovery checks passed at', width, 'px')
    await page.close()
  }
} finally { await browser.close() }
