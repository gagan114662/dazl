// One app instance for test/pg-table-isolation.test.ts: its own Postgres pool on the shared schema (PT_SCHEMA), the
// real route handlers and the real session lookup (pg-session-loader.mjs), beside a second instance serving the other
// tenant. Phases, each started by a barrier both instances reach:
//   seed  - sign up through the auth route (a real session), then write one marked row into EVERY tenant-scoped table
//           for this tenant (tenant-seed.ts)
//   own   - GET every session route as the owner, with its own ids: which tables' markers come back shows which
//           tables each route reads on Postgres (the positive control: the seed is visible through the API)
//   sweep - one instance at a time: call every session route and method as this tenant with each of the OTHER
//           tenant's row ids and stored values (a keyword, a domain, ...) in the path, the query and the body, under
//           every column name in the schema, once per action the route's source handles, plus once with nothing. No response may carry anything of the other
//           tenant's. The other instance snapshots its rows before and compares after: unchanged, byte for byte.
// Routes still on the raw SQLite handle cannot run here (DB_PATH is a trap that cannot be opened): they answer an
// error, which is recorded as 'sqlite' for that route, never as a pass. No network: every outbound fetch throws.
// Rate-limit counters are cleared between calls, so a 429 never stands in for a refusal.
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import { withJar, type Jar } from './pg-session-headers.ts'
import { pgDb, setDb } from '../../lib/db/client.ts'
import { ROUTES, routeFile } from '../tenant-isolation-manifest.ts'
import { seedTenant, snapshot, tenantTables } from './tenant-seed.ts'
import { TENANT_COLUMNS } from './tenant-tables.ts'

process.env.DB_PATH = '/nonexistent-dazl-dir/app.db'
Object.assign(process.env, { PUBLIC_BASE_URL: 'https://app.dazl.test', DAZL_MASTER_KEY: Buffer.alloc(32, 9).toString('base64') })
globalThis.fetch = (async (u: unknown) => { throw new Error(`Unexpected network call: ${String(u)}`) }) as typeof fetch
const db = pgDb({ connectionString: process.env.DAZL_TEST_PG_URL!, searchPath: process.env.PT_SCHEMA, max: 4 })
setDb(db)
const tag = process.env.PT_TAG!, otherTag = process.env.PT_OTHER_TAG!, first = process.env.PT_FIRST === '1'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const barrier = async (phase: string, value: unknown = null) => {
  await db.run('INSERT INTO pt_barrier (phase, tag, value) VALUES (?, ?, ?)', [phase, tag, JSON.stringify(value)])
  for (;;) {
    const rows = await db.all<{ tag: string; value: string }>('SELECT tag, value FROM pt_barrier WHERE phase = ?', [phase])
    if (rows.length === 2) return JSON.parse(rows.find(r => r.tag !== tag)!.value)
    await sleep(5)
  }
}
const req = (url: string, method: string, body?: unknown) => new NextRequest(`https://app.dazl.test${url}`, {
  method, headers: { 'content-type': 'application/json', host: 'app.dazl.test', origin: 'https://app.dazl.test', 'x-forwarded-for': `203.0.113.${first ? 5 : 6}` },
  body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body) })
const KEYS = ['id', 'ids', 'job_id', 'jobId', 'lead_id', 'leadId', 'lead', 'lead_ids', 'scan_job_id', 'batch_id', 'batch', 'thread_id', 'message_id', 'draft_id', 'sequence_id', 'campaign_id', 'monitor_id', 'watch_id', 'brief_id', 'newsjack_id', 'reply_id', 'step_id', 'connection_id', 'domain', 'slug']
// every column name of every table, so a route reading any field by name gets the value
const COLUMNS = (await db.all<{ c: string }>("SELECT DISTINCT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema()")).map(r => r.c)
const NAMES = [...new Set([...KEYS, ...COLUMNS])].filter(k => k !== 'action')
const withIds = (x: string, action?: string) => ({ ...Object.fromEntries(NAMES.map(k => [k, k.endsWith('ids') ? [x] : x])), ...(action ? { action } : {}) })
const query = (x: string) => '?' + new URLSearchParams(Object.fromEntries(KEYS.map(k => [k, x]))).toString()
// the actions a route's handler switches on, read from its source
const actions = (path: string) => { const src = readFileSync(new URL(`../../app/api/${path}/${routeFile(path)}`, import.meta.url), 'utf8'); return [...new Set([...src.matchAll(/case '([\w-]+)'|action === '([\w-]+)'/g)].map(m => m[1] ?? m[2]))] }
const routes = ROUTES.filter(r => r.auth === 'session')
const handlers = new Map<string, (...a: unknown[]) => Promise<Response>>()
for (const r of routes) {
  try { const m = await import(`../../app/api/${r.path}/${routeFile(r.path)}`) as Record<string, (...a: unknown[]) => Promise<Response>>; if (m[r.method]) handlers.set(`${r.method} ${r.path}`, m[r.method]) } catch { /* recorded below as unloadable */ }
}
// what the process logged while a call ran: a route that failed on the SQLite trap says so there
let logged = ''
for (const k of ['error', 'warn'] as const) console[k] = (...a: unknown[]) => { logged += a.map(x => x instanceof Error ? `${x.message}` : String(x)).join(' ') + '\n' }
process.stderr.write = ((c: string | Uint8Array) => { logged += String(c); return true }) as typeof process.stderr.write
const SQLITE = /nonexistent-dazl-dir|SQLITE|open database|directory does not exist/i
// one call: the route's text, or the error it threw (with what it logged); at most 10 s
const call = async (jar: Jar, r: { path: string; method: string }, id: string | null, action?: string) => {
  logged = ''
  const out = await call1(jar, r, id, action)
  return { ...out, log: logged }
}
const call1 = async (jar: Jar, r: { path: string; method: string }, id: string | null, action?: string) => {
  await db.run('DELETE FROM rate_limits')
  const h = handlers.get(`${r.method} ${r.path}`)
  if (!h) return { status: -1, text: 'unloadable' }
  const params = Object.fromEntries([...r.path.matchAll(/\[(\w+)\]/g)].map(m => [m[1], id ?? 'none']))
  const url = `/api/${r.path.replace(/\[(\w+)\]/g, () => id ?? 'none')}${id ? query(id) : ''}`
  try {
    const res = await Promise.race([withJar(jar, () => h(req(url, r.method, id ? withIds(id, action) : action ? { action } : {}), { params: Promise.resolve(params) })), sleep(10_000).then(() => { throw new Error('timeout') })])
    return { status: res.status, text: await res.text() }
  } catch (e) { return { status: 0, text: e instanceof Error ? e.message : String(e) } }
}

// ---- seed ----
await barrier('start')
const jar: Jar = new Map()
// #357: sign-up needs mail delivery; a test transport keeps every message in the outbox (nothing leaves the process)
process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://fixture.invalid'; process.env.SYSTEM_MAIL_FROM = 'fixture@example.test'
const { setTransportForTests } = await import('../../lib/system-mail.ts')
setTransportForTests(async m => { await db.run('INSERT INTO system_mail_outbox (id, user_id, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)', [crypto.randomUUID(), 'fixture', m.to, m.subject, m.text, Math.floor(Date.now() / 1000)]) })
const signup = await import('../../app/api/auth/signup/route.ts')
const { signUpStamp } = await import('../../lib/signup-stamp.ts')
const up = await withJar(jar, () => signup.POST(req('/api/auth/signup', 'POST', { email: `${tag}@example.test`, password: `pw-${tag}-${process.env.PT_PW}`, name: tag, business_name: `Biz ${tag}`, form_stamp: signUpStamp() })))
if (up.status !== 200 || jar.has('dazl_session')) throw new Error(`signup ${up.status} ${await up.text()}`)
// #357: the account confirms its email (the link from the outbox), then signs in
const link = /\/verify#t=([a-f0-9]{64})/.exec((await db.get<{ body: string }>('SELECT body FROM system_mail_outbox WHERE to_email = ?', [`${tag}@example.test`]))?.body ?? '')?.[1]
const confirmed = await withJar(new Map(), async () => (await import('../../app/api/auth/verify/route.ts')).POST(req('/api/auth/verify', 'POST', { token: link })))
if (confirmed.status !== 200) throw new Error(`verify ${confirmed.status} ${await confirmed.text()}`)
const inn = await withJar(jar, async () => (await import('../../app/api/auth/signin/route.ts')).POST(req('/api/auth/signin', 'POST', { email: `${tag}@example.test`, password: `pw-${tag}-${process.env.PT_PW}` })))
if (inn.status !== 200 || !jar.has('dazl_session')) throw new Error(`signin ${inn.status} ${await inn.text()}`)
const me = (await db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', [`${tag}@example.test`]))!.id
const seeded = await seedTenant(db, me, tag)
const other = await barrier('seeded', { tenant: me, ids: seeded.ids, texts: seeded.texts }) as { tenant: string; ids: Record<string, string[]>; texts: string[] }
const ownIds = [...new Set(Object.values(seeded.ids).flat())], otherIds = [...new Set([...Object.values(other.ids).flat(), ...other.texts])]
// The caller's own rows as JSON (ownership resolved by snapshot(): direct tenant columns, parent chains for tables
// without one, and the identity tables), refreshed lazily after any write. Provenance for the leak check below: a
// foreign-looking string is the caller's own data only when it is present in THIS set and the response carrying it
// also carries the caller's own tenant identity. No token ever enters a query - the search is in-memory.
let ownRows: string | null = null
const own = async () => { ownRows ??= Object.values(await watch()).join('\n'); return ownRows }

// ---- own: which tables each route returns to their owner ----
const reads: Record<string, string[]> = {}   // route -> tables whose own marker came back
const status: Record<string, string> = {}   // route -> 'ok' | 'sqlite' | 'error <status>'
for (const r of routes.filter(x => x.method === 'GET')) {
  const key = `${r.method} ${r.path}`
  const seen = new Set<string>()
  let ran = false, sqlite = false
  for (const id of [null, ...ownIds]) {
    const res = await call(jar, r, id)
    if (SQLITE.test(res.text + res.log)) sqlite = true
    if (res.status > 0 && res.status < 500) ran = true
    for (const m of res.text.matchAll(new RegExp(`${tag}~(\\w+)`, 'g'))) seen.add(m[1])
  }
  reads[key] = [...seen].sort()
  status[key] = ran ? 'ok' : sqlite ? 'sqlite' : 'error'
}
await barrier('owned')

// ---- sweep: one instance at a time ----
const violations: string[] = []
const calls = { total: 0, refusedOrEmpty: 0 }
const sweep = async () => {
  for (const r of routes) {
    const key = `${r.method} ${r.path}`
    for (const action of r.method === 'GET' ? [undefined] : [undefined, ...actions(r.path)]) for (const id of [null, ...otherIds]) {
      const res = await call(jar, r, id, action)
      calls.total++
      if (r.method !== 'GET' && res.status >= 200 && res.status < 300) ownRows = null
      if (await leak(res.text, id)) violations.push(`${key}${action ? ` ${action}` : ''} ${id ?? '(no id)'} -> ${res.status} [${leakWhy}]: ${res.text.slice(0, 300)}`)
      else calls.refusedOrEmpty++
      if (r.method !== 'GET' && status[key] !== 'ok') status[key] = res.status > 0 && res.status < 500 ? 'ok' : SQLITE.test(res.text + res.log) || status[key] === 'sqlite' ? 'sqlite' : 'error'
    }
  }
}
// Anything of the other tenant's in a response that the caller did not send itself: a token carrying the other
// tenant's tag, or its tenant id echoed beyond this call's own id. Ownership is judged PER ENCLOSING ROW OBJECT,
// never from the whole response: a token is excused only when (a) this very call sent it (a route echoing what it
// was given leaks nothing), or (b) the row object carrying it self-identifies as the caller's (a tenant identity
// field equal to this tenant) AND the exact token is present in the caller's own current rows. A token in a row
// with no caller identity - including a foreign row that omits its tenant_id while the caller happens to have stored
// the same string - is a leak; so is any token in a non-JSON response beyond the call's own echo.
const ID_KEYS = [...TENANT_COLUMNS, 'tenant']
// The (object, key, value) scopes of every string carrying the other tenant's tag in a JSON response: ownership is
// judged per enclosing row object, never from the whole response. null when the response is not JSON.
const tagScopes = (plain: string): Record<string, unknown>[] | null => {
  let doc: unknown
  try { doc = JSON.parse(plain) } catch { return null }
  const out: Record<string, unknown>[] = []
  const walk = (x: unknown) => {
    if (Array.isArray(x)) { for (const v of x) walk(v); return }
    if (x && typeof x === 'object') {
      let has = false
      for (const v of Object.values(x)) if (typeof v === 'string' && v.includes(otherTag)) has = true
      if (has) out.push(x as Record<string, unknown>)
      for (const v of Object.values(x)) walk(v)
    }
  }
  walk(doc)
  return out
}
const tokensOf = (x: string) => [...x.matchAll(new RegExp(`[A-Za-z0-9_.~-]*${otherTag}[A-Za-z0-9_.~-]*`, 'g'))].map(m => m[0])
// diagnostics for the last leak() verdict: which branch fired, the exact token, and the row that carried it
let leakWhy = ''
const leak = async (text: string, sent: string | null) => {
  leakWhy = ''
  const plain = text.replace(/\\u007e|%7E/gi, '~')
  if (plain.includes(other.tenant) && !(sent ?? '').includes(other.tenant)) { leakWhy = `branch=tenant-identity token=${other.tenant}`; return true }
  if (!plain.includes(otherTag)) return false
  const scopes = tagScopes(plain)
  if (scopes === null) { const tok = tokensOf(plain).find(t => !(sent ?? '').includes(t)); if (tok) leakWhy = `branch=unstructured token=${tok}`; return !!tok }   // no row structure: echo only
  const covered = new Set<string>()
  for (const obj of scopes) {
    // the identity rows (users, organizations) carry the tenant as their own `id`: such a row self-identifies only
    // when that id is this caller's (any other id is not an identity, so the row stays unidentified)
    const id = ID_KEYS.map(k => obj[k]).find((v): v is string => typeof v === 'string') ?? (obj.id === me ? me : undefined)
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'string') continue
      for (const tok of tokensOf(v)) {
        if ((sent ?? '').includes(tok)) { covered.add(tok); continue }                    // (a) this very call's echo
        if (id === me && (await own()).includes(tok)) { covered.add(tok); continue }     // (b) the row self-identifies as the caller's AND the value is in its rows
        leakWhy = `branch=row token=${tok} key=${k} rowIdentity=${id ?? 'NONE'} rowKeys=${Object.keys(obj).join(',')} row=${JSON.stringify(obj).slice(0, 300)} inOwnRows=${id === me ? (await own()).includes(tok) : 'n/a'}`
        return true                                                 // (c) foreign or unidentified row: leak
      }
    }
  }
  // Every OTHER token occurrence must still be accounted for. tagScopes only collects objects that hold the token as
  // a DIRECT string value, so a token inside an array of strings ("ids": ["TAG~x"]), a bare array, or an array of
  // arrays collects no scope and the loop above never judges it. Any token not sent by this call and not covered by a
  // judged scope is a leak no per-object rule examined - fail closed, never a silent pass.
  const unscoped = tokensOf(plain).find(t => !covered.has(t) && !(sent ?? '').includes(t))
  if (unscoped) { leakWhy = `branch=unscoped token=${unscoped}`; return true }
  return false
}
const watch = async () => snapshot(db, me)
let changed: string[] = []
// the watching instance snapshots its rows before the other starts, and compares once it is done
const phase = async (sweeping: boolean, n: number) => {
  if (sweeping) { await barrier(`ready-${n}`); await sweep(); await barrier(`swept-${n}`); return }
  const before = await watch(); await barrier(`ready-${n}`); await barrier(`swept-${n}`); const after = await watch()
  changed = Object.keys(before).filter(t => before[t] !== after[t])
}
await phase(first, 1)
await phase(!first, 2)

// detector self-test, every run: the red plants must be caught, the caller's own identified row must pass.
{
  const redToken = `${otherTag}~redplant-${tag}`
  // R1: unsent, unstored foreign token, no row identity
  if (!(await leak(JSON.stringify({ domain: redToken }), null))) violations.push(`detector red plant NOT caught: unsent unstored foreign token excused`)
  // R2: foreign tenant identity
  if (!(await leak(JSON.stringify({ tenant_id: other.tenant }), null))) violations.push(`detector red plant NOT caught: foreign tenant identity excused`)
  const planted = `${otherTag}~selfstored-${tag}`
  const tts = await tenantTables(db)
  const t = [...tts.keys()][0]
  const cols = tts.get(t)!
  const tenantCol = cols.find(c => TENANT_COLUMNS.includes(c.column))?.column
  const textCol = cols.find(c => c.type === 'text' && c.column !== tenantCol)?.column
  if (tenantCol && textCol) {
    const prev = (await db.get<{ v: string }>(`SELECT ${textCol} AS v FROM ${t} WHERE ${tenantCol} = ? LIMIT 1`, [me]))!.v
    await db.run(`UPDATE ${t} SET ${textCol} = ? WHERE ${tenantCol} = ?`, [planted, me])
    ownRows = null
    // L1: the caller's own row, self-identified, carrying its own stored value: NOT a leak
    if (await leak(JSON.stringify({ tenant: me, tables: { [t]: [{ [tenantCol]: me, [textCol]: planted }] } }), null)) violations.push(`detector false positive: caller's own identified row flagged`)
    // R3: a foreign row carrying the other tenant's id, bundled into an own-identity export
    if (!(await leak(JSON.stringify({ tenant: me, tables: { [t]: [{ [tenantCol]: me, [textCol]: planted }, { [tenantCol]: other.tenant, [textCol]: `${otherTag}~other-row` }] } }), null))) violations.push(`detector red plant NOT caught: identified foreign row bundled into own export excused`)
    // R4: the collision case - a foreign row OMITTING its id, carrying a token the caller also stored
    if (!(await leak(JSON.stringify({ tenant: me, tables: { [t]: [{ [tenantCol]: me, [textCol]: prev }, { [textCol]: planted }] } }), null))) violations.push(`detector red plant NOT caught: unidentified foreign row with colliding own-stored token excused`)
    await db.run(`UPDATE ${t} SET ${textCol} = ? WHERE ${tenantCol} = ?`, [prev, me])
    ownRows = null
    // R5: once the value has left the caller's rows it is foreign again
    if (!(await leak(JSON.stringify({ tenant: me, tables: { [t]: [{ [tenantCol]: me, [textCol]: planted }] } }), null))) violations.push(`detector provenance wrong: value excused after it left the caller's rows`)
  }
  // R7: a foreign token inside an array of strings collects no row scope
  if (!(await leak(JSON.stringify({ ids: [`${otherTag}~x`] }), null))) violations.push(`detector red plant NOT caught: foreign token in an array of strings excused`)
  // R8: a bare array carrying a foreign token collects no row scope either
  if (!(await leak(JSON.stringify([`${otherTag}~x`]), null))) violations.push(`detector red plant NOT caught: foreign token in a bare array excused`)
  // R9: an array of arrays inside an own-identity export
  if (!(await leak(JSON.stringify({ tenant: me, tables: { t: [[`${otherTag}~x`, 1]] } }), null))) violations.push(`detector red plant NOT caught: foreign token in nested arrays inside an own-identity export excused`)
  // identity rows: the caller's own users row (its id is the tenant) carrying a value the caller stored there is NOT a
  // leak (L2); the same row shape under another id is unidentified, so the token is a leak (R6)
  const prevName = (await db.get<{ v: string | null }>('SELECT business_name AS v FROM users WHERE id = ?', [me]))?.v ?? null
  await db.run('UPDATE users SET business_name = ? WHERE id = ?', [planted, me]); ownRows = null
  if (await leak(JSON.stringify({ tenant: me, tables: { users: [{ id: me, business_name: planted }] } }), null)) violations.push(`detector false positive: caller's own users row flagged`)
  if (!(await leak(JSON.stringify({ tenant: me, tables: { users: [{ id: `not-${me}`, business_name: planted }] } }), null))) violations.push(`detector red plant NOT caught: identity row under another id excused`)
  await db.run('UPDATE users SET business_name = ? WHERE id = ?', [prevName, me]); ownRows = null
}

console.log(JSON.stringify({ tag, tenant: me, seeded: Object.keys(seeded.ids).sort(), failed: seeded.failed, reads, status, violations, changed, calls }))
await db.close()
