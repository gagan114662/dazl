import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const esbuild = require('esbuild')
const { chromium } = require('playwright')
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('#2084: a completed search renders its actual actionable signal status', async () => {
  const out = execFileSync(process.execPath, [
    '--experimental-strip-types', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/signal-ui-fixture-2084.mts',
  ], { cwd: root, encoding: 'utf8', timeout: 60000 })
  const fixture = JSON.parse(out)
  assert.equal(fixture.status, 200)
  assert.equal(fixture.body.status, 'done')
  const job = fixture.body.job_id
  assert.match(job, /^[a-f0-9]{24}$/)
  const bundle = await esbuild.build({
    stdin: { contents: "import React from 'react'; import { createRoot } from 'react-dom/client'; import LeadsClient from '@/app/app/leads/leads-client'; createRoot(document.getElementById('root')).render(<LeadsClient />)", resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error',
    alias: { '@': root, react: realpathSync(path.join(root, 'node_modules/react')), 'react-dom': realpathSync(path.join(root, 'node_modules/react-dom')) }, nodePaths: (process.env.NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
    plugins: [{ name: 'node-shims', setup(b) {
      b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' }))
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = (n) => ({ toString: () => "shim".repeat(n).slice(0, n) })', loader: 'js' }))
    } }],
    define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.stack ?? error.message))
    await page.route('**/*', async route => {
      const u = new URL(route.request().url())
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
      if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
      if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
      if (u.pathname === '/api/scan/status') return json(fixture.body)
      if (u.pathname === '/api/leads') return json({ job_id: job, leads: [] })
      if (u.pathname === '/api/scan/jobs') return json({ jobs: [] })
      if (u.pathname === '/api/leads/play-research') return json({ job_id: job, research: [] })
      return json({}, 404)
    })
    await page.goto(`http://dazl.test/app/leads?job_id=${job}`)
    const notice = page.getByText('One buying signal needs rewording', { exact: true })
    try {
      await notice.waitFor({ timeout: 10000 })
    } catch (error) {
      throw new Error(`Signal notice did not appear; page errors: ${JSON.stringify(errors)}; body: ${await page.locator('body').innerText()}`, { cause: error })
    }
    assert.equal(await notice.count(), 1)
    const panel = notice.locator('..')
    const text = await panel.innerText()
    assert.match(text, /Eröffnet einen neuen Standort/)
    assert.match(text, /dazl searched for this as you wrote it/)
    // The note's words are owned by test/signal-outcome-2084.test.ts; this check owns that the page shows the status's own note whole.
    const note = fixture.body.outcome?.wordings?.find(w => w.text === 'Eröffnet einen neuen Standort')?.note
    assert.equal(typeof note, 'string', 'the status response carries a note for the unread wording')
    assert.ok(text.includes(note), `the notice shows the whole note: ${note}`)
    assert.equal(await panel.getByRole('link').getAttribute('href'), '/app/business')
  } finally {
    await browser.close()
  }
})

test('#2084 #1862 #1727 #1042: Leads ties notices to the current job and gates weekly watches', async () => {
  // Status-response validation prevents a wrong-job response from reaching this render guard, so seed the real hooks with stale state.
  const ts = require('typescript')
  const fs = require('node:fs/promises')
  const fixture = JSON.parse(execFileSync(process.execPath, [
    '--experimental-strip-types', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/signal-ui-fixture-2084.mts',
  ], { cwd: root, encoding: 'utf8', timeout: 60000 }))
  assert.equal(fixture.status, 200)
  const job = fixture.body.job_id
  const bundle = await esbuild.build({
    stdin: { contents: "import React from 'react'; import { createRoot } from 'react-dom/client'; import LeadsClient from '@/app/app/leads/leads-client'; createRoot(document.getElementById('root')).render(<LeadsClient />)", resolveDir: root, loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error',
    alias: { '@': root, react: realpathSync(path.join(root, 'node_modules/react')), 'react-dom': realpathSync(path.join(root, 'node_modules/react-dom')) }, nodePaths: (process.env.NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
    plugins: [
      { name: 'state-fixture', setup(b) {
        b.onLoad({ filter: /leads-client\.tsx$/ }, async ({ path: file }) => {
          const source = await fs.readFile(file, 'utf8')
          const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
          const wanted = new Set(['icp', 'jobId', 'status', 'outcomeNotes', 'keyState'])
          const replacements = []
          const visit = node => {
            if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(parsed) === 'useState') {
              const name = node.name.elements[0]?.getText(parsed)
              if (wanted.has(name) && node.initializer.arguments.length === 1) {
                const arg = node.initializer.arguments[0]
                replacements.push({ start: arg.getStart(parsed), end: arg.getEnd(), text: `globalThis.__leadsFixture.${name}` })
              }
            }
            ts.forEachChild(node, visit)
          }
          visit(parsed)
          assert.equal(replacements.length, wanted.size, 'each fixture value must initialize the real component state')
          let contents = source
          for (const r of replacements.sort((a, b) => b.start - a.start)) contents = contents.slice(0, r.start) + r.text + contents.slice(r.end)
          return { contents, loader: 'tsx', resolveDir: path.dirname(file) }
        })
      } },
      { name: 'node-shims', setup(b) {
        b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' }))
        b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = (n) => ({ toString: () => "shim".repeat(n).slice(0, n) })', loader: 'js' }))
      } },
    ],
    define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.stack ?? error.message))
    const base = {
      icp: { icp: fixture.body.icp, source: 'user' }, jobId: job, status: 'done',
      outcomeNotes: { job, freeSearchKept: false, wordings: fixture.body.outcome.wordings }, keyState: null,
    }
    let state = base
    await page.route('**/*', async route => {
      const u = new URL(route.request().url())
      if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><div id="root"></div><script>window.__leadsFixture=${JSON.stringify(state)}</script><script src="/bundle.js"></script></body></html>` })
      if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
    })
    const load = async next => {
      state = next
      await page.goto('http://dazl.test/app/leads')
      try {
        await page.getByText('Profile used:', { exact: false }).waitFor({ timeout: 10000 })
      } catch (error) {
        const body = (await page.locator('body').innerText()).replace(/[\w.+-]+@[\w.-]+/g, '[redacted]')
        throw new Error(`Leads profile did not appear; state: ${next.status}; errors: ${JSON.stringify(errors)}; body: ${body.slice(0, 1000)}`, { cause: error })
      }
    }
    for (const [label, change, expected] of [
      ['current done', {}, 1],
      ['different job', { outcomeNotes: { ...base.outcomeNotes, job: 'a'.repeat(24) } }, 0],
      ['running', { status: 'running' }, 0],
      ['failed', { status: 'failed' }, 0],
      ['no notes', { outcomeNotes: { ...base.outcomeNotes, wordings: null } }, 0],
      ['read wording', { outcomeNotes: { ...base.outcomeNotes, wordings: [fixture.body.outcome.wordings[0]] } }, 0],
    ]) {
      await load({ ...base, ...change })
      assert.equal(await page.getByTestId('signal-notes').count(), expected, label)
    }
    for (const [label, status, note, expected] of [
      ['current failed', 'failed', { job, freeSearchKept: true, wordings: null }, 1],
      ['different job', 'failed', { job: 'a'.repeat(24), freeSearchKept: true, wordings: null }, 0],
      ['not returned', 'failed', { job, freeSearchKept: false, wordings: null }, 0],
      ['finished', 'done', { job, freeSearchKept: true, wordings: null }, 0],
      ['missing outcome', 'failed', null, 0],
    ]) {
      await load({ ...base, status, outcomeNotes: note })
      const notice = page.getByTestId('free-search-not-used')
      assert.equal(await notice.count(), expected, label)
      if (expected) assert.equal(await notice.innerText(), "This search didn't use up a free search.")
    }
    for (const [label, keyState, expected] of [
      ['key available', { has_key: true, trial: null }, 1],
      ['no key with trial', { has_key: false, trial: { remaining: 1 } }, 0],
      ['usage unavailable', null, 0],
    ]) {
      await load({ ...base, keyState })
      await page.getByText('Profile used:', { exact: false }).click()
      assert.equal(await page.getByRole('button', { name: 'Watch this weekly' }).count(), expected, label)
    }
  } finally {
    await browser.close()
  }
})
