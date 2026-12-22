import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cwd = fileURLToPath(new URL('../..', import.meta.url))
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
// Keep the observed HTTP markup for the failure cases so they can break one marker at a time.
const landing = '<main id="main" class="app-ui lp min-h-screen flex flex-col front-landing"><section class="front-wrap front-hero"><h1>Find leads worth <span>writing to.</span></h1></section></main>'
const signInScript = '/_next/static/chunks/sign-in.js'

async function check(t, body, status = 200) {
  const server = createServer((req, res) => {
    switch (req.url) {
      case '/': res.writeHead(status).end(body); break
      case '/api/health': res.end(JSON.stringify({ ok: true, commit: sha })); break
      case '/sign-in': res.end(`<script src="${signInScript}"></script>`); break
      case signInScript: res.end('sessionStorage.getItem("dazl_from")'); break
      case '/app':
      case '/app/leads':
      case '/app?setup=site': res.writeHead(307, { Location: '/sign-in' }).end(); break
      default: res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const args = ['ops/acceptance/checks/one-search-screen.sh']
  const env = { ...process.env, BASE_URL: `http://127.0.0.1:${server.address().port}`, SHA: sha }
  try {
    const { stdout } = await run('bash', args, { cwd, env })
    return { code: 0, stdout }
  } catch (error) {
    if (typeof error.code !== 'number') throw error
    return { code: error.code, stdout: error.stdout }
  }
}

function readShippedLanding() {
  const source = readFileSync(new URL('../../web/app/page.tsx', import.meta.url), 'utf8')
  const main = source.match(/<main\b[^>]*>/)?.[0].replace('className=', 'class=') ?? ''
  const heading = source.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)
  return { main, heading: heading?.[0] ?? '', hero: heading?.[1].trim() ?? '' }
}

test('the signed-out release check accepts the landing markers in the app being released', async t => {
  // Feed the current page’s static JSX through HTTP so a copy or class change cannot leave the check pinned to old markup.
  const { main, heading } = readShippedLanding()
  const { code, stdout } = await check(t, `${main}${heading}</main>`)
  assert.equal(code, 0, stdout)
})

test('the staging runbook describes the shipped app landing page', () => {
  const docs = readFileSync(new URL('../../docs/STAGING.md', import.meta.url), 'utf8')
  const start = docs.indexOf('- **Home page on staging.**')
  const end = docs.indexOf('\n- **Release check', start)
  assert.notEqual(start, -1, 'the staging home-page section is missing')
  assert.notEqual(end, -1, 'the staging home-page section has no release-check boundary')
  const section = docs.slice(start, end)
  const { hero } = readShippedLanding()
  assert.ok(hero, 'the shipped app must have a nonempty landing heading')
  assert.match(section, /HTTP 200/)
  assert.match(section, /landing class/)
  assert.match(section, /shipped hero/)
  assert.match(section, /No separate home page service is needed/)
  assert.doesNotMatch(section, /id="app"/)
})

for (const [description, body] of [
  ['a blank 200', ''],
  ['a page missing the landing class', landing.replace('front-landing', 'front-landing-placeholder')],
  ['a page missing the hero', landing.replace('Find leads worth <span>writing to.</span>', '')],
]) {
  test(`the signed-out release check rejects ${description}`, async t => {
    const { code, stdout } = await check(t, body)
    assert.equal(code, 1, stdout)
    assert.match(stdout, /^FAIL: the home page at \/ answered but does not serve the app landing page/m)
  })
}

test('the signed-out release check rejects a 503 even with the expected landing HTML', async t => {
  const { code, stdout } = await check(t, landing, 503)
  assert.equal(code, 1, stdout)
  assert.match(stdout, /^FAIL: the home page at \/ returned HTTP 503/m)
})
