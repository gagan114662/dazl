// #1672: the Content-Security-Policy the app sends.
// - Every page that is not a signed-in /app page (prerendered; a nonce would need a request): the static policy in
//   next.config.ts. Scripts still need 'unsafe-inline' there, because the framework's inline scripts in a prerendered page
//   differ per page and build; inline <style> elements and plugins are refused.
// - A signed-in /app page (already rendered per request): still ENFORCES the policy it had before, and also gets a per-request
//   nonce policy from proxy.ts as Content-Security-Policy-Report-Only, with the prerendered shell's own inline scripts allowed
//   by hash. What that policy would refuse is reported to /api/csp-report. Enforcing it is a later one-line change.
// What a build really serves is checked by test/smoke/csp.smoke.mjs (part of `npm run test:smoke`, which CI runs on the build).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import 'next/dist/server/node-environment-baseline.js'
import nextTesting from 'next/experimental/testing/server.js'
import nextConfig from '../next.config.ts'
import { appContentSecurityPolicy } from '../lib/csp.ts'
import { CHUNK_RECOVERY_INLINE, STALL_WATCH_INLINE } from '../lib/inline-scripts.ts'
import { CHUNK_RECOVERY_FN, STALL_WATCH_FN } from '../lib/inline-scripts.generated.ts'
import { installChunkRecovery } from '../lib/chunk-recovery.ts'
import { installStallWatch } from '../lib/stall-recovery.ts'
import { cspReportLine } from '../lib/ops/csp-report.ts'
import { generatedModule, inlineSource } from '../scripts/gen-inline-scripts.mts'
import { allowsAnyInline, inlineScripts, parseCsp, refusedInlineScripts, scriptSources } from './helpers/csp-audit.mjs'

const origin = 'http://127.0.0.1'
const web = fileURLToPath(new URL('../', import.meta.url))
const LEGACY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
const configHeaders = async (path: string) => (await nextTesting.unstable_getResponseFromNextConfig({ url: origin + path, nextConfig })).headers
// Runs a child test file through the real route/proxy files; returns its output without the JSON log lines.
function child(loader: string, file: string) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', loader, '--test', file],
    { cwd: web, env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  const out = (r.stdout + r.stderr).split('\n').filter(l => !l.startsWith('{"level"')).join('\n')
  assert.equal(r.status, 0, out)
  return out
}
// "# pass" from the TAP reporter (Node 22, CI), "ℹ pass" from the spec one (newer Node)
const passed = (out: string, n: number) => { assert.match(out, new RegExp(`^(?:#|ℹ) pass ${n}\\b`, 'm')); assert.match(out, /^(?:#|ℹ) fail 0\b/m) }

test('#1672 a public page: the static policy refuses inline <style> elements and plugins, and keeps the other limits', async () => {
  for (const path of ['/', '/terms', '/pricing', '/sign-in', '/application']) {
    const headers = await configHeaders(path)
    const csp = headers.get('content-security-policy')
    assert.ok(csp, `${path}: a policy`)
    assert.ok(!csp.includes(','), `${path}: exactly one policy`)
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
    assert.equal(headers.get('content-security-policy-report-only'), null, path)
  }
})

test('#1672 an /app page: the enforced policy is unchanged while the nonce policy is report-only, and the other security headers stay', async () => {
  for (const path of ['/app', '/app/leads', '/app/leads/abc']) {
    const headers = await configHeaders(path)
    assert.equal(headers.get('content-security-policy'), LEGACY, `${path}: exactly the policy every page had before, and only one`)
    assert.match(headers.get('strict-transport-security') ?? '', /preload/, path)
    assert.equal(headers.get('x-frame-options'), 'DENY', path)
    assert.equal(headers.get('x-content-type-options'), 'nosniff', path)
  }
})

test('#1672 an /app page: the report-only policy the real proxy sends (nonce, shell hashes, forwarded to the render)', () => {
  passed(child('./test/helpers/tenant-route-loader.mjs', './test/helpers/csp-proxy-runtime.mts'), 6)
})

test('#1672 the report endpoint through the real route file: never cross-origin, size capped, rate limited, logs three reduced facts', () => {
  passed(child('./test/helpers/health-route-loader.mjs', './test/helpers/csp-report-runtime.mts'), 1)
})

test('#1672 the /app nonce policy and the public one agree on everything but scripts, styles and where reports go', async () => {
  const app = parseCsp(appContentSecurityPolicy('AAAAAAAAAAAAAAAAAAAAAA=='))
  const pub = parseCsp((await configHeaders('/')).get('content-security-policy'))
  const rest = (m: Map<string, string[]>) => [...m].filter(([k]) => !/^(script|style)-src|^report-uri$/.test(k)).sort(([a], [b]) => a.localeCompare(b))
  assert.deepEqual(rest(app), rest(pub))
})

test('#1672 one source: the text a layout emits is the text whose sha256 is in the policy, and no function is serialized at run time', () => {
  const sha = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`
  const scripts = scriptSources(appContentSecurityPolicy('AAAAAAAAAAAAAAAAAAAAAA==')) ?? []
  for (const text of [CHUNK_RECOVERY_INLINE, STALL_WATCH_INLINE, 'requestAnimationFrame(function(){$RT=performance.now()});']) assert.ok(scripts.includes(sha(text)))
  assert.equal(scripts.filter(s => s.startsWith("'sha256-")).length, 3, 'and only those three')
  // the layouts emit those two constants verbatim, and nothing else inline
  assert.match(readFileSync(web + 'app/layout.tsx', 'utf8'), /<script dangerouslySetInnerHTML=\{\{ __html: CHUNK_RECOVERY_INLINE \}\} \/>/)
  assert.match(readFileSync(web + 'app/app/layout.tsx', 'utf8'), /<script dangerouslySetInnerHTML=\{\{ __html: STALL_WATCH_INLINE \}\} \/>/)
  // file:line:text for every line that could write one; comment lines do not count
  const hits = spawnSync('grep', ['-rnE', 'dangerouslySetInnerHTML|<style[ >]|<script[ >]|next/script', 'app', 'lib', '--include=*.tsx'], { cwd: web, encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)
  const inline = [...new Set(hits.filter(h => !/^[^:]+:\d+:\s*(\/\/|\{\/\*|\*)/.test(h)).map(h => h.split(':')[0]))].sort()
  assert.deepEqual(inline, ['app/app/layout.tsx', 'app/layout.tsx'], 'no other inline script or inline <style> element is written anywhere in the app (global-error and not-found included)')
  // the constants are built from the checked-in text, never from Function.toString(): a bundler's minifier cannot change them
  assert.ok(CHUNK_RECOVERY_INLINE.startsWith(`(${CHUNK_RECOVERY_FN})(window, `)); assert.ok(STALL_WATCH_INLINE.startsWith(`(${STALL_WATCH_FN})(window, `))
  for (const file of ['lib/chunk-recovery.ts', 'lib/stall-recovery.ts', 'lib/inline-scripts.ts', 'lib/csp.ts', 'proxy.ts', 'app/layout.tsx', 'app/app/layout.tsx']) {
    assert.doesNotMatch(readFileSync(web + file, 'utf8').replace(/^\s*\/\/.*$/gm, ''), /\.toString\(\)/, `${file}: no function is serialized at run time`)
  }
  // React's shell-time script: the renderer Next ships must still write exactly the text that is hashed
  const fizz = readFileSync(web + 'node_modules/next/dist/compiled/react-dom/cjs/react-dom-server.node.production.js', 'utf8')
  assert.ok(fizz.includes('"requestAnimationFrame(function(){$RT=performance.now()});"'))
})

test('#1672 the checked-in script text is the functions as written (regenerate with scripts/gen-inline-scripts.mts after editing one)', () => {
  // compared without whitespace: Node versions blank out type annotations with different spacing
  const bare = (s: string) => s.replace(/\s+/g, '')
  assert.equal(bare(CHUNK_RECOVERY_FN), bare(inlineSource(installChunkRecovery)), 'lib/chunk-recovery.ts changed: run scripts/gen-inline-scripts.mts')
  assert.equal(bare(STALL_WATCH_FN), bare(inlineSource(installStallWatch)), 'lib/stall-recovery.ts changed: run scripts/gen-inline-scripts.mts')
  assert.equal(bare(readFileSync(web + 'lib/inline-scripts.generated.ts', 'utf8')), bare(generatedModule()))
  // and each is one self-contained function expression
  for (const fn of [CHUNK_RECOVERY_FN, STALL_WATCH_FN]) assert.equal(typeof vm.runInNewContext(`(${fn})`), 'function')
})

test('#1672 a violation report is reduced to the directive, the blocked origin and the page route template', () => {
  const line = cspReportLine({ 'csp-report': {
    'document-uri': 'https://dazl.test/app/leads/9f3c2a1b?job=secret-job&email=owner@example.test', 'effective-directive': 'script-src-elem',
    'violated-directive': 'script-src-elem', 'blocked-uri': 'https://cdn.example.test/path/a.js?token=abc', disposition: 'report',
    'script-sample': 'var customer = "Example Customer"', 'original-policy': "script-src 'self'", referrer: 'https://dazl.test/app/leads?q=private',
  } })
  assert.deepEqual(line, { level: 'warn', type: 'csp_report', directive: 'script-src-elem', blocked: 'https://cdn.example.test', path: '/app/leads/[id]', disposition: 'report' })
  assert.doesNotMatch(JSON.stringify(line), /9f3c2a1b|secret-job|owner@|token|abc|Example Customer|private/)
  // the Reporting API shape, an inline block, and an enforced one
  assert.deepEqual(cspReportLine([{ type: 'csp-violation', url: 'https://dazl.test/app', body: { effectiveDirective: 'style-src-elem', blockedURL: 'inline', documentURL: 'https://dazl.test/app', disposition: 'enforce' } }]),
    { level: 'warn', type: 'csp_report', directive: 'style-src-elem', blocked: 'inline', path: '/app', disposition: 'enforce' })
  // nothing typed by the sender survives as free text
  const odd = cspReportLine({ 'csp-report': { 'effective-directive': 'script-src', 'blocked-uri': 'javascript:alert("x y z")', 'document-uri': 'not a url at all ?x=1' } })
  assert.deepEqual(odd, { level: 'warn', type: 'csp_report', directive: 'script-src', blocked: 'javascript', path: '/[unknown]', disposition: 'report' })
  assert.equal(cspReportLine({ 'csp-report': { 'effective-directive': 'Some Free Text <b>', 'blocked-uri': 'inline' } }), null)
  for (const junk of [null, 1, 'x', {}, [], { 'csp-report': 'x' }, [{ type: 'deprecation', body: {} }]]) assert.equal(cspReportLine(junk), null)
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
