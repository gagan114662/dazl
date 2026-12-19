// #1672: the Content-Security-Policy the app sends. Two policies:
// - a signed-in /app page (already rendered per request): a per-request nonce from proxy.ts, with the prerendered shell's own
//   inline scripts allowed by hash. No 'unsafe-inline', no 'unsafe-eval' for scripts.
// - every other page (prerendered; a nonce would need a request): the static policy in next.config.ts. Scripts still need
//   'unsafe-inline' there, because the framework's inline scripts in a prerendered page differ per page and build; inline <style>
//   elements and plugins are refused.
// What a build really serves is checked by test/smoke/csp.smoke.mjs (part of `npm run test:smoke`, which CI runs on the build).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import 'next/dist/server/node-environment-baseline.js'
import nextTesting from 'next/experimental/testing/server.js'
import nextConfig from '../next.config.ts'
import { allowsAnyInline, inlineScripts, parseCsp, refusedInlineScripts, scriptSources } from './helpers/csp-audit.mjs'

const origin = 'http://127.0.0.1'
const web = fileURLToPath(new URL('../', import.meta.url))
const configHeaders = async (path: string) => (await nextTesting.unstable_getResponseFromNextConfig({ url: origin + path, nextConfig })).headers

test('#1672 a public page: the static policy refuses inline <style> elements and plugins, and keeps the other limits', async () => {
  for (const path of ['/', '/terms', '/pricing', '/sign-in', '/application']) {
    const csp = (await configHeaders(path)).get('content-security-policy')
    assert.ok(csp, `${path}: a policy`)
    const all = parseCsp(csp)
    assert.deepEqual(all.get('default-src'), ["'self'"], path)
    assert.deepEqual(all.get('style-src-elem'), ["'self'"], `${path}: only the app's stylesheets`)
    assert.deepEqual(all.get('style-src-attr'), ["'unsafe-inline'"], `${path}: style attributes (the app sets them) still apply`)
    assert.deepEqual(all.get('object-src'), ["'none'"], path)
    assert.deepEqual(all.get('frame-ancestors'), ["'none'"], path)
    assert.deepEqual(all.get('base-uri'), ["'self'"], path)
    assert.deepEqual(all.get('form-action'), ["'self'"], path)
    assert.deepEqual(all.get('connect-src'), ["'self'"], path)
    const scripts = scriptSources(csp) ?? []
    assert.ok(!scripts.includes("'unsafe-eval'"), `${path}: no eval`)
    assert.ok(!scripts.some(s => s.startsWith("'nonce-")), `${path}: no nonce: a prerendered page has no request to take one from`)
    assert.ok(!scripts.some(s => /^https?:|^\*/.test(s)), `${path}: no other origin`)
  }
})

test('#1672 an /app page: next.config.ts sends no policy of its own (proxy.ts sends the nonce one), and keeps the other security headers', async () => {
  for (const path of ['/app', '/app/leads', '/app/leads/abc']) {
    const headers = await configHeaders(path)
    assert.equal(headers.get('content-security-policy'), null, `${path}: one policy, the proxy's`)
    assert.match(headers.get('strict-transport-security') ?? '', /preload/, path)
    assert.equal(headers.get('x-frame-options'), 'DENY', path)
    assert.equal(headers.get('x-content-type-options'), 'nosniff', path)
  }
})

test('#1672 an /app page: the policy the real proxy sends (nonce, shell hashes, forwarded to the render)', () => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', '--test', './test/helpers/csp-proxy-runtime.mts'],
  { cwd: web, env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, (r.stdout + r.stderr).split('\n').filter(l => !l.startsWith('{"level"')).join('\n'))
  // "# pass" from the TAP reporter (Node 22, CI), "ℹ pass" from the spec one (newer Node)
  assert.match(r.stdout, /^(?:#|ℹ) pass 5\b/m)
  assert.match(r.stdout, /^(?:#|ℹ) fail 0\b/m)
})

test('#1672 the /app policy and the public one agree on everything but scripts and styles', async () => {
  const { appContentSecurityPolicy } = await import('../lib/csp.ts')
  const app = parseCsp(appContentSecurityPolicy('AAAAAAAAAAAAAAAAAAAAAA=='))
  const pub = parseCsp((await configHeaders('/'))!.get('content-security-policy')!)
  const rest = (m: Map<string, string[]>) => [...m].filter(([k]) => !/^(script|style)-src/.test(k)).sort(([a], [b]) => a.localeCompare(b))
  assert.deepEqual(rest(app), rest(pub))
})

test('#1672 the hashed shell scripts are the ones the layouts write, and the one React writes into a prerendered shell', () => {
  // lib/csp.ts hashes these exact expressions; a layout that starts passing something else must change both
  assert.match(readFileSync(web + 'app/layout.tsx', 'utf8'), /__html: chunkRecoveryScript\(process\.env\.NEXT_PUBLIC_DAZL_BUILD \|\| ''\)/)
  assert.match(readFileSync(web + 'app/app/layout.tsx', 'utf8'), /__html: stallWatchScript\(\)/)
  const csp = readFileSync(web + 'lib/csp.ts', 'utf8')
  assert.match(csp, /chunkRecoveryScript\(process\.env\.NEXT_PUBLIC_DAZL_BUILD \|\| ''\)/); assert.match(csp, /stallWatchScript\(\)/)
  // no other inline script or inline <style> element is written anywhere in the app
  const inline = spawnSync('grep', ['-rlE', 'dangerouslySetInnerHTML|<style[ >]|next/script', 'app', 'lib', '--include=*.tsx'], { cwd: web, encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).sort()
  assert.deepEqual(inline, ['app/app/layout.tsx', 'app/layout.tsx'])
  // React's shell-time script: the renderer Next ships must still write exactly the text that is hashed
  const fizz = readFileSync(web + 'node_modules/next/dist/compiled/react-dom/cjs/react-dom-server.node.production.js', 'utf8')
  assert.ok(fizz.includes('"requestAnimationFrame(function(){$RT=performance.now()});"'))
  assert.ok(csp.includes("'requestAnimationFrame(function(){$RT=performance.now()});'"))
})

test('#1672 the audit used on built pages: nonce, hash, unsafe-inline, data blocks, script files', () => {
  const html = '<script src="/a.js"></script><script type="application/ld+json">{}</script><script>one()</script><script nonce="n1">two()</script><script nonce="other">three()</script>'
  assert.deepEqual(inlineScripts(html).map(s => s.text), ['one()', 'two()', 'three()'])
  const one = inlineScripts(html)[0].sha256
  assert.deepEqual(refusedInlineScripts(html, `script-src 'self' 'nonce-n1' 'sha256-${one}'`).map(s => s.text), ['three()'])
  assert.deepEqual(refusedInlineScripts(html, "script-src 'self' 'nonce-n1'").map(s => s.text), ['one()', 'three()'])
  assert.deepEqual(refusedInlineScripts(html, "default-src 'self'").map(s => s.text), ['one()', 'two()', 'three()'])
  assert.deepEqual(refusedInlineScripts(html, "script-src 'self' 'unsafe-inline'"), [])
  assert.equal(allowsAnyInline("script-src 'self' 'unsafe-inline'"), true)
  assert.equal(allowsAnyInline("script-src 'self' 'unsafe-inline' 'nonce-n1'"), false, "a nonce switches 'unsafe-inline' off")
  assert.deepEqual(refusedInlineScripts(html, "script-src 'self' 'unsafe-inline' 'nonce-n1'").map(s => s.text), ['one()', 'three()'])
})
