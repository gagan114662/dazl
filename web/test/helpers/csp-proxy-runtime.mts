// #1672: the Content-Security-Policy the real proxy (web/proxy.ts) sends for a signed-in /app page. Run in its own process with the
// tenant-route loader (it resolves the proxy's '@/' imports and next/server), like proxy-gate-runtime.mts. Real store, real session.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb, setDb } from '../../lib/db/client.ts'
import { createPasswordUser, createSession } from '../../lib/auth-db.ts'
import { resetStoreWarmForTest } from '../../lib/store-warm.ts'
import { chunkRecoveryScript } from '../../lib/chunk-recovery.ts'
import { stallWatchScript } from '../../lib/stall-recovery.ts'
import { proxy } from '../../proxy.ts'
import { allowsAnyInline, parseCsp, refusedInlineScripts, scriptSources } from './csp-audit.mjs'

const require = createRequire(import.meta.url)
// Next's own reader of the nonce in the request's policy (what puts the nonce on the scripts it renders).
const { getScriptNonceFromHeader } = require('next/dist/server/app-render/get-script-nonce-from-header.js') as { getScriptNonceFromHeader(v: string): string | undefined }

afterEach(() => { setDb(null); resetStoreWarmForTest() })

async function store() {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  await createPasswordUser({ id: 'u1', email: 'a@example.com', name: 'A', business_name: 'B', password_hash: 'h', salt: 's' }, db)
  return { raw, db, token: await createSession('u1', db) }
}
const req = (path: string, token: string) => new NextRequest(`https://dazl.test${path}`, { headers: { cookie: `dazl_session=${token}` } })
const sha = (s: string) => createHash('sha256').update(s).digest('base64')
const policy = (r: Response) => r.headers.get('content-security-policy') ?? ''

test('#1672 proxy: a signed-in /app page gets a per-request nonce policy with no unsafe-inline or unsafe-eval for scripts', async () => {
  const { db, token } = await store(); setDb(db)
  for (const path of ['/app', '/app/leads']) {
    const r = await proxy(req(path, token))
    assert.equal(r.headers.get('x-middleware-next'), '1', `${path}: served`)
    const csp = policy(r)
    const scripts = scriptSources(csp) ?? []
    assert.ok(scripts.includes("'self'"), `${path}: the app's own script files`)
    assert.ok(!scripts.includes("'unsafe-inline'"), `${path}: no unsafe-inline for scripts`)
    assert.ok(!scripts.includes("'unsafe-eval'"), `${path}: no unsafe-eval`)
    assert.ok(!scripts.includes("'strict-dynamic'"), `${path}: the prerendered shell's script files carry no nonce, so 'self' must keep counting`)
    assert.equal(allowsAnyInline(csp), false)
    const nonce = getScriptNonceFromHeader(csp)
    assert.ok(nonce && Buffer.from(nonce, 'base64').length >= 16, `${path}: a nonce Next can read, at least 128 bits`)
    // Next reads the nonce from the REQUEST it renders, so the same policy is forwarded on it
    assert.equal(r.headers.get('x-middleware-request-content-security-policy'), csp, `${path}: the policy is forwarded to the render`)
    assert.match(r.headers.get('x-middleware-override-headers') ?? '', /(^|,)content-security-policy(,|$)/)
    const all = parseCsp(csp)
    assert.deepEqual(all.get('object-src'), ["'none'"]); assert.deepEqual(all.get('frame-ancestors'), ["'none'"])
    assert.deepEqual(all.get('base-uri'), ["'self'"]); assert.deepEqual(all.get('form-action'), ["'self'"])
    assert.deepEqual(all.get('style-src-elem'), ["'self'", `'nonce-${nonce}'`], `${path}: no inline <style> element without the nonce`)
  }
})

test('#1672 proxy: every request gets its own nonce', async () => {
  const { db, token } = await store(); setDb(db)
  const seen = new Set<string>()
  for (let i = 0; i < 20; i++) seen.add(getScriptNonceFromHeader(policy(await proxy(req('/app/leads', token)))) ?? '')
  assert.equal(seen.size, 20); assert.ok(!seen.has(''))
})

test('#1672 proxy: the inline scripts of the prerendered /app shell (no request, so no nonce) are allowed by hash, and only those', async () => {
  const { db, token } = await store(); setDb(db)
  const csp = policy(await proxy(req('/app/leads', token)))
  const nonce = getScriptNonceFromHeader(csp)
  const hashes = (scriptSources(csp) ?? []).filter(s => s.startsWith("'sha256-")).map(s => s.slice(8, -1)).sort()
  const shell = [chunkRecoveryScript(process.env.NEXT_PUBLIC_DAZL_BUILD || ''), stallWatchScript(), 'requestAnimationFrame(function(){$RT=performance.now()});']
  assert.deepEqual(hashes, shell.map(sha).sort())
  // a page as served: the shell's three scripts bare, then the per-request part with the nonce: nothing refused
  const page = `<html><head><script>${shell[0]}</script></head><body><script>${shell[1]}</script><script id="_R_">${shell[2]}</script>`
    + `<script nonce="${nonce}">self.__next_f.push([1,"x"])</script><script src="/_next/static/chunks/a.js" async=""></script></body></html>`
  assert.deepEqual(refusedInlineScripts(page, csp), [])
  // an injected inline script, and one replaying another request's nonce, are refused
  const refused = refusedInlineScripts(page + '<script>alert(1)</script><script nonce="AAAAAAAAAAAAAAAAAAAAAA==">alert(2)</script>', csp)
  assert.deepEqual(refused.map(s => s.text), ['alert(1)', 'alert(2)'])
})

test('#1672 proxy: the 503 retry page and the sign-in redirect run nothing', async () => {
  const { raw, db, token } = await store(); setDb(db)
  const away = await proxy(req('/app/leads', 'f'.repeat(64)))
  assert.match(away.headers.get('location') ?? '', /\/sign-in$/)
  raw.close()
  const retry = await proxy(req('/app/leads', token))
  assert.equal(retry.status, 503)
  const all = parseCsp(policy(retry))
  assert.deepEqual(all.get('default-src'), ["'none'"]); assert.equal(all.has('script-src'), false, 'no script source at all')
  assert.deepEqual(all.get('frame-ancestors'), ["'none'"])
  assert.deepEqual(refusedInlineScripts('<script>alert(1)</script>', policy(retry)).length, 1)
})

test('#1672 proxy: an API call gets no page policy from the proxy', async () => {
  const { db, token } = await store(); setDb(db)
  const r = await proxy(req('/api/usage', token))
  assert.equal(r.headers.get('content-security-policy'), null)
  assert.equal(r.headers.get('x-middleware-request-content-security-policy'), null)
})
