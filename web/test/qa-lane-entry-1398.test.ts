// #1398: what a real user can and cannot start on production.
// 1. The real handlers, run as a production server (test/helpers/qa-lane-entry-1398-runtime.mts): the only request that starts
//    the isolated Claude-only job is the first-run screen's own Claude Web Search opt-in, from an account with its own
//    Anthropic key. The three names in the audit, and every other way to post the lane's markers, start nothing.
// 2. The screens: no file a browser loads names a retired mode, and no signed-in screen sends a scan mode any more
//    (GetFoolish/dazl-qa#6: a search is typed on the home page's form only).
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const web = fileURLToPath(new URL('../', import.meta.url))

test('#1398 production server: only the first-run Claude Web Search opt-in starts the isolated Claude-only job', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' }
  for (const k of ['NODE_TEST_CONTEXT', 'DAZL_ENV', 'DAZL_COMPANY_FIRST_TENANT_ID', 'DAZL_SCAN_SHARED_QUEUE', 'DAZL_QUEUE_TENANTS', 'DATABASE_URL']) delete env[k]
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/scan-route-loader.mjs', '--test', '--test-reporter=tap', './test/helpers/qa-lane-entry-1398-runtime.mts'],
  { cwd: web, env, encoding: 'utf8', timeout: 90000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 6\b/); assert.match(r.stdout, /# fail 0\b/)
})

function sources(dir: string): string[] {
  return readdirSync(join(web, dir), { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name)
    return e.isDirectory() ? sources(p) : /\.tsx?$/.test(e.name) ? [p] : []
  })
}

test('#1398 the screens: no retired mode name, and no signed-in screen sends a scan mode (a search starts on the home page form)', () => {
  const pages = sources('app').filter(p => !p.startsWith(join('app', 'api')))
  assert.ok(pages.includes(join('app', 'app', 'leads', 'leads-client.tsx')), 'the Leads screen is among the files read')
  const modes = new Map<string, string[]>()
  for (const p of pages) {
    const text = readFileSync(join(web, p), 'utf8')
    assert.doesNotMatch(text, /first5_claude_only|claude_only_pinned/, `${p} names a retired QA mode`)
    // A request body that sets mode: a quoted value or a named constant.
    for (const m of text.matchAll(/\bmode:\s*('([^']*)'|"([^"]*)"|[A-Z][A-Z0-9_]*\b)/g)) {
      const value = m[2] ?? m[3] ?? m[1]
      modes.set(value, [...(modes.get(value) ?? []), p])
    }
  }
  // GetFoolish/dazl-qa#6: the first-run screen and the Leads search form (the only senders of first5 and the website
  // profile review) are gone, so no file a browser loads from this app sets a scan mode.
  const scanModes = [...modes.keys()].filter(v => /first5|claude|qa|review_v\d|_v\d+$/i.test(v)).sort()
  assert.deepEqual(scanModes, [], JSON.stringify([...modes]))
})
