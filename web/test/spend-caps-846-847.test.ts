// #846 / #847: every account is capped per scan, per day and per month, from the environment with safe built-in defaults,
// never unlimited (lib/llm/spend-pool.ts windowCap / accountLimits), and an account without its own operator entry is
// reserved at the model transport (lib/scan/spend-cap.ts reserveScanSpend: inside a scan in the scan cap's own
// transaction; outside one through the account spend context ownerGuarded opens). Synthetic ids, stub costs, both
// engines for the store (SQLite in memory; Postgres when DAZL_TEST_PG_URL is set). No provider is called.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Db } from '../lib/db/client.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import {
  accountLimits, OWNER_DAY_CEILING_USD, OWNER_DAY_DEFAULT_USD, OWNER_MONTH_CEILING_USD, OWNER_MONTH_DEFAULT_USD, ownerLimits, poolRows, windowCap,
} from '../lib/llm/spend-pool.ts'
import { reserveScanSpend, runWithAccountSpend, runWithTenantSpend, runWithoutAccountSpend, runWithScanSpend, scanCapConfig, scanSpendCalls, scanSpendRow, type ScanSpendCtx } from '../lib/scan/spend-cap.ts'
import { bothEngines } from './helpers/engines.ts'

const A = 'a'.repeat(32), B = 'b'.repeat(32)
const T0 = Date.UTC(2026, 10, 13, 12) / 1000
const refusedWith = (reason: string) => (e: unknown) => e instanceof SpendRefused && e.reason === reason
const rows = async (db: Db, owner: string) => (await poolRows(db, owner)).map(r => [r.period, Math.round(Number(r.reserved_usd) * 1e6) / 1e6, Math.round(Number(r.reported_usd) * 1e6) / 1e6, Number(r.calls)])

test('#846 #847 caps from env: missing -> built-in default; 0, negative, Infinity, NaN, text -> ignored (never unlimited); above the ceiling -> clamped; an account entry wins', () => {
  // Missing: the built-in defaults, for every account.
  assert.deepEqual(accountLimits(A, {}), { day: OWNER_DAY_DEFAULT_USD, month: OWNER_MONTH_DEFAULT_USD })
  assert.deepEqual([OWNER_DAY_DEFAULT_USD, OWNER_MONTH_DEFAULT_USD, OWNER_DAY_CEILING_USD, OWNER_MONTH_CEILING_USD], [10, 100, 100, 1000])
  assert.deepEqual(windowCap('day', A, {}), { usd: 10, source: 'default', env: 'DAZL_OWNER_DAY_MAX_USD', clamped: false, ignored: [] })
  // A deployment setting.
  assert.deepEqual(windowCap('day', A, { DAZL_OWNER_DAY_MAX_USD: '4.5' }), { usd: 4.5, source: 'env', env: 'DAZL_OWNER_DAY_MAX_USD', clamped: false, ignored: [] })
  assert.deepEqual(windowCap('month', A, { DAZL_OWNER_MONTH_MAX_USD: ' 40 ' }), { usd: 40, source: 'env', env: 'DAZL_OWNER_MONTH_MAX_USD', clamped: false, ignored: [] })
  // Anything that is not a positive finite number is not a limit: the default applies and the setting is reported.
  for (const bad of ['0', '-1', '-0', 'Infinity', '-Infinity', 'NaN', 'abc', ' ', '1e999', '0x', 'unlimited']) {
    for (const w of ['day', 'month'] as const) {
      const name = w === 'day' ? 'DAZL_OWNER_DAY_MAX_USD' : 'DAZL_OWNER_MONTH_MAX_USD'
      const c = windowCap(w, A, { [name]: bad })
      assert.deepEqual([c.usd, c.source, c.ignored], [w === 'day' ? 10 : 100, 'default', [name]], `${name}=${JSON.stringify(bad)}`)
    }
  }
  // Above the ceiling: clamped, so no setting can mean "unlimited".
  assert.deepEqual(windowCap('day', A, { DAZL_OWNER_DAY_MAX_USD: '1000000' }), { usd: 100, source: 'env', env: 'DAZL_OWNER_DAY_MAX_USD', clamped: true, ignored: [] })
  assert.deepEqual(windowCap('month', A, { DAZL_OWNER_MONTH_MAX_USD: '5000' }), { usd: 1000, source: 'env', env: 'DAZL_OWNER_MONTH_MAX_USD', clamped: true, ignored: [] })
  // The account's own entry wins (exact id), clamped too; a malformed entry falls to the deployment setting, then the default.
  const env = { DAZL_RUN_MAX_USD_USERS: `${A}:0.5,${B}:0`, DAZL_OWNER_MONTH_MAX_USD_USERS: `${A}:99999`, DAZL_OWNER_DAY_MAX_USD: '3' }
  assert.deepEqual(windowCap('day', A, env), { usd: 0.5, source: 'account', env: 'DAZL_RUN_MAX_USD_USERS', clamped: false, ignored: [] })
  assert.deepEqual(windowCap('month', A, env), { usd: 1000, source: 'account', env: 'DAZL_OWNER_MONTH_MAX_USD_USERS', clamped: true, ignored: [] })
  assert.deepEqual(windowCap('day', B, env), { usd: 3, source: 'env', env: 'DAZL_OWNER_DAY_MAX_USD', clamped: false, ignored: ['DAZL_RUN_MAX_USD_USERS'] })
  assert.deepEqual(windowCap('day', 'c'.repeat(32), env).source, 'env')
  // ownerLimits: only an account with a valid entry keeps the PooledGuard path, and its other window is never unlimited.
  assert.deepEqual(ownerLimits(A, { DAZL_RUN_MAX_USD_USERS: `${A}:2` }), { day: 2, month: 100 })
  assert.equal(ownerLimits(B, env), null, 'a 0 entry is not an entry: the default path (and default number) applies')
  assert.deepEqual(accountLimits(B, env), { day: 3, month: 100 })
})

test('#846 review R7: only plain decimals count (0x10, 1e2, +5 are not limits: the default applies); in an account list the first VALID entry wins', () => {
  for (const bad of ['0x10', '1e2', '+5', '5e-1', '٥', '1_000']) {
    assert.deepEqual([windowCap('day', A, { DAZL_OWNER_DAY_MAX_USD: bad }).usd, windowCap('day', A, { DAZL_OWNER_DAY_MAX_USD: bad }).source], [10, 'default'], bad)
    assert.equal(windowCap('month', A, { DAZL_OWNER_MONTH_MAX_USD_USERS: `${A}:${bad}` }).source, 'default', `entry ${bad}`)
  }
  assert.deepEqual(windowCap('day', A, { DAZL_RUN_MAX_USD_USERS: `${A}:0,${A}:5` }), { usd: 5, source: 'account', env: 'DAZL_RUN_MAX_USD_USERS', clamped: false, ignored: [] })
  assert.deepEqual(windowCap('day', A, { DAZL_RUN_MAX_USD_USERS: `${A}:0x10,${A}:2.5` }).usd, 2.5)
  assert.deepEqual(ownerLimits(A, { DAZL_RUN_MAX_USD_USERS: `${A}:abc,${A}:1` }), { day: 1, month: 100 })
})

test('#846 the per-scan cap: missing -> CAD 5 default; 0 or malformed -> every paid scan call refused (fails closed, never unlimited); higher -> clamped', () => {
  const c = scanCapConfig({})
  assert.ok(c.ok && Math.abs(c.capUsd - 5 / 1.5) < 1e-9)
  for (const bad of ['0', '-1', 'Infinity', 'abc']) assert.deepEqual(scanCapConfig({ DAZL_SCAN_CAP_CAD: bad }), { ok: false, reason: 'cap_config_invalid' }, bad)
  const hi = scanCapConfig({ DAZL_SCAN_CAP_CAD: '500' })
  assert.ok(hi.ok && hi.capCad === 18.75, 'held to the ceiling')
})

async function job(db: Db, id: string, tenant: string) {
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts) VALUES (?, ?, 'Biz', 'software', 'Toronto', 'running', 1)", [id, tenant])
}
const scanCtx = (db: Db, jobId: string, tenantId: string, o: Partial<ScanSpendCtx> = {}): ScanSpendCtx => ({ db, jobId, tenantId, attempt: 1, cap: scanCapConfig({}), accountLimits: null, clock: () => T0, ...o })

bothEngines('#846 inside a scan: a model call of an account without an entry reserves its day and month in the scan cap transaction; past the day cap it is refused owner_pool_limit, recorded, and the scan cap is untouched', async ({ db }) => {
  await job(db, 'j1', A)
  const ctx = scanCtx(db, 'j1', A, { accountLimits: { day: 0.5, month: 100 } })
  const h = await runWithScanSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.3))
  assert.ok(h)
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.3, 0, 1], ['m:2026-11', 0.3, 0, 1]])
  // Settled to the vendor-reported cost: every window moves with the scan's own ledger.
  await h!.settle(0.1)
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.1, 0.1, 1], ['m:2026-11', 0.1, 0.1, 1]])
  assert.equal((await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd, 0.1)
  // 0.45 more would pass the 0.5 day cap: refused before any request, recorded as a refusal, the scan's cap unchanged.
  await assert.rejects(runWithScanSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.45)), refusedWith('owner_pool_limit'))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.1, 0.1, 1], ['m:2026-11', 0.1, 0.1, 1]], 'nothing moved')
  assert.equal((await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd, 0.1)
  assert.deepEqual((await scanSpendCalls(db, 'j1', A)).map(c => `${c.status}:${c.reason}`).sort(), ['refused:owner_pool_limit', 'settled:null'])
  // #1167: the account limit refused a step of this attempt, so the attempt sends nothing more, not a render either.
  await assert.rejects(runWithScanSpend(ctx, () => reserveScanSpend('render', () => 0.45)), refusedWith('owner_pool_limit'))
  // A new attempt of the same scan, the windows under their caps: a priced step that is not a model call is counted on the windows too (#1167)...
  const r = await runWithScanSpend({ ...ctx }, () => reserveScanSpend('render', () => 0.3))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.4, 0.1, 2], ['m:2026-11', 0.4, 0.1, 2]])
  // ...settles with its vendor cost like a model call, and one that would pass the day cap is refused
  // (reported_usd stays the model calls' vendor-reported cost: a non-model step settles reserved_usd only)
  await r!.settle(0.3)
  await assert.rejects(runWithScanSpend({ ...ctx }, () => reserveScanSpend('tinyfish.search', () => 0.2)), refusedWith('owner_pool_limit'))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.4, 0.1, 2], ['m:2026-11', 0.4, 0.1, 2]], 'the refused search moved nothing')
  // The scan's own cap refusing releases the windows it would have taken, in the same transaction.
  await assert.rejects(runWithScanSpend({ ...ctx, accountLimits: { day: 50, month: 100 } }, () => reserveScanSpend('llm.anthropic', () => 3.3)), refusedWith('over_cap'))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.4, 0.1, 2], ['m:2026-11', 0.4, 0.1, 2]], 'released')
  // Tenant scope: B's windows are its own.
  await job(db, 'j2', B)
  await runWithScanSpend(scanCtx(db, 'j2', B, { accountLimits: { day: 0.5, month: 100 } }), () => reserveScanSpend('llm.openai', () => 0.45))
  assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.45, 0, 1], ['m:2026-11', 0.45, 0, 1]])
  // accountLimits null (the runner's own PooledGuard reserves instead): the transport leaves the pool alone, so no call counts twice.
  await job(db, 'j3', 'c'.repeat(32))
  await runWithScanSpend(scanCtx(db, 'j3', 'c'.repeat(32), { accountLimits: null }), () => reserveScanSpend('llm.anthropic', () => 0.2))
  assert.deepEqual(await rows(db, 'c'.repeat(32)), [])
})

bothEngines('#847 outside a scan: the month cap refuses across days while each day is under its own cap; the refusal writes nothing; a refused call is never sent', async ({ db }) => {
  const day = (d: number) => Date.UTC(2026, 10, d, 12) / 1000
  const at = (d: number, usd: number) => runWithAccountSpend({ db, tenantId: A, limits: { day: 0.5, month: 1 }, clock: () => day(d) }, () => reserveScanSpend('llm.anthropic', () => usd))
  for (const d of [1, 2]) await at(d, 0.45)
  await assert.rejects(at(3, 0.15), refusedWith('owner_pool_limit'))
  const r = await rows(db, A)
  assert.deepEqual(r, [['d:2026-11-01', 0.45, 0, 1], ['d:2026-11-02', 0.45, 0, 1], ['m:2026-11', 0.9, 0, 2]], 'no row for the 3rd: a refusal leaves the store as it was')
  // Still admitted when it fits (0.1 left in the month), and settled to the vendor's figure on every window.
  const h = await at(3, 0.1)
  await h!.settle(0.04)
  assert.deepEqual((await rows(db, A)).filter(x => String(x[0]).startsWith('m:')), [['m:2026-11', 0.94, 0.04, 3]])
  // A new month starts from zero.
  await runWithAccountSpend({ db, tenantId: A, limits: { day: 0.5, month: 1 }, clock: () => Date.UTC(2026, 11, 1, 12) / 1000 }, () => reserveScanSpend('llm.anthropic', () => 0.5))
  // #846 review R2: outside a scan and an account, a model call is refused (fails closed); only the named escape hatch
  // (offline evals, test doubles) passes, and a non-model kind outside a scan is ungated as before.
  await assert.rejects(reserveScanSpend('llm.anthropic', () => 0.5), refusedWith('no_spend_context'))
  await assert.rejects(reserveScanSpend('llm.openai', () => 0.5), refusedWith('no_spend_context'))
  assert.equal(await runWithoutAccountSpend('test', () => reserveScanSpend('llm.anthropic', () => 0.5)), null)
  assert.equal(await reserveScanSpend('render', () => 0.5), null)
  // An operator-named account (limits null: its PooledGuard reserved): the transport adds nothing.
  assert.equal(await runWithAccountSpend({ db, tenantId: B, limits: null }, () => reserveScanSpend('llm.anthropic', () => 0.5)), null)
  assert.deepEqual(await rows(db, B), [])
})

bothEngines('#1167 outside a scan, in an account context: every priced step counts on the day / month windows, a free one moves nothing, and an account at its cap sends nothing (free steps too)', async ({ db }) => {
  const acct = <T>(fn: () => Promise<T>) => runWithAccountSpend({ db, tenantId: A, limits: { day: 0.5, month: 10 }, clock: () => T0 }, fn)
  const r = await acct(() => reserveScanSpend('render', () => 0.2))
  await r!.settle(0.2)
  await acct(() => reserveScanSpend('tinyfish.search', () => 0.1))
  await acct(() => reserveScanSpend('apollo.people', () => 0.1))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.4, 0, 3], ['m:2026-11', 0.4, 0, 3]], 'reported_usd is model calls only')
  assert.equal(await acct(() => reserveScanSpend('tinyfish.fetch', () => 0)), null, 'a free step: no hold')
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.4, 0, 3], ['m:2026-11', 0.4, 0, 3]], 'the free step moved nothing')
  await assert.rejects(acct(() => reserveScanSpend('pdl.people', () => 0.2)), refusedWith('owner_pool_limit'))
  await acct(() => reserveScanSpend('llm.anthropic', () => 0.1)) // exactly to the cap
  await assert.rejects(acct(() => reserveScanSpend('tinyfish.search', () => 0)), refusedWith('owner_pool_limit'), 'at the cap a free step is refused too')
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.5, 0, 4], ['m:2026-11', 0.5, 0, 4]])
  // Outside both a scan and an account, a non-model step is not on any account (TinyFish's own tenant / global counts bound it).
  assert.equal(await reserveScanSpend('render', () => 0.5), null)
})

bothEngines('#1167 an operator-named account (limits null: its PooledGuard counts its models): its other priced steps count on its own entry, in a scan and outside one', async ({ db }) => {
  const prevD = process.env.DAZL_RUN_MAX_USD_USERS, prevM = process.env.DAZL_OWNER_MONTH_MAX_USD_USERS
  process.env.DAZL_RUN_MAX_USD_USERS = `${B}:0.5`; process.env.DAZL_OWNER_MONTH_MAX_USD_USERS = `${B}:20`
  try {
    // a model call is the PooledGuard's: the transport adds nothing
    assert.equal(await runWithAccountSpend({ db, tenantId: B, limits: null, clock: () => T0 }, () => reserveScanSpend('llm.anthropic', () => 0.3)), null)
    assert.deepEqual(await rows(db, B), [])
    await runWithAccountSpend({ db, tenantId: B, limits: null, clock: () => T0 }, () => reserveScanSpend('render', () => 0.3))
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.3, 0, 1], ['m:2026-11', 0.3, 0, 1]])
    await job(db, 'jn', B)
    const ctx = scanCtx(db, 'jn', B, { accountLimits: null })
    await runWithScanSpend(ctx, () => reserveScanSpend('llm.openai', () => 0.4))
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.3, 0, 1], ['m:2026-11', 0.3, 0, 1]], 'the model call is not counted twice')
    await runWithScanSpend(ctx, () => reserveScanSpend('tinyfish.fetch', () => 0.1))
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.4, 0, 2], ['m:2026-11', 0.4, 0, 2]])
    await assert.rejects(runWithScanSpend(ctx, () => reserveScanSpend('apollo.org', () => 0.2)), refusedWith('owner_pool_limit'))
  } finally {
    if (prevD === undefined) delete process.env.DAZL_RUN_MAX_USD_USERS; else process.env.DAZL_RUN_MAX_USD_USERS = prevD
    if (prevM === undefined) delete process.env.DAZL_OWNER_MONTH_MAX_USD_USERS; else process.env.DAZL_OWNER_MONTH_MAX_USD_USERS = prevM
  }
})

const withEnv = async (vars: Record<string, string>, fn: () => Promise<void>) => {
  const prev = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try { await fn() } finally { for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v }
}

bothEngines('#1167 council: a non-model hold settles like a model one (lower actual -> windows drop; kept / uncertain -> the worst case stays), a scan-cap refusal gives its windows back, and a named account whose entry no longer resolves is counted on the defaults', async ({ db }) => {
  await withEnv({ DAZL_RUN_MAX_USD_USERS: `${B}:5`, DAZL_OWNER_MONTH_MAX_USD_USERS: `${B}:20` }, async () => {
    await job(db, 'jn', B)
    const named = scanCtx(db, 'jn', B, { accountLimits: null })
    const pdl = await runWithScanSpend(named, () => reserveScanSpend('pdl.people', () => 1.4))
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 1.4, 0, 1], ['m:2026-11', 1.4, 0, 1]])
    await pdl!.settle(0.56)
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.56, 0, 1], ['m:2026-11', 0.56, 0, 1]], 'the named account\'s own windows settle to the actual (reported_usd: models only)')
    const r = await runWithScanSpend(named, () => reserveScanSpend('render', () => 0.2))
    r!.uncertain()
    await r!.settle(0.01)
    assert.deepEqual(await rows(db, B), [['d:2026-11-13', 0.76, 0, 2], ['m:2026-11', 0.76, 0, 2]], 'an uncertain hold keeps its worst case')
  })
  await job(db, 'j1', A)
  const ctx = scanCtx(db, 'j1', A, { accountLimits: { day: 5, month: 10 } })
  const kept = await runWithScanSpend(ctx, () => reserveScanSpend('render', () => 0.3))
  await kept!.settle(null)
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.3, 0, 1], ['m:2026-11', 0.3, 0, 1]], 'no reported cost: the worst case stays')
  // the scan's own cap (CAD 5) refuses a priced render: the windows it took in that transaction are given back
  await assert.rejects(runWithScanSpend({ ...ctx }, () => reserveScanSpend('render', () => 3.3)), refusedWith('over_cap'))
  assert.deepEqual(await rows(db, A), [['d:2026-11-13', 0.3, 0, 1], ['m:2026-11', 0.3, 0, 1]], 'released')
  // fail closed: accountLimits null but the account has no operator entry (any more): its non-model steps count on the defaults
  const C = 'c'.repeat(32)
  await job(db, 'jc', C)
  await withEnv({ DAZL_OWNER_DAY_MAX_USD: '0.5' }, async () => {
    await runWithScanSpend(scanCtx(db, 'jc', C, { accountLimits: null }), () => reserveScanSpend('tinyfish.fetch', () => 0.4))
    assert.deepEqual(await rows(db, C), [['d:2026-11-13', 0.4, 0, 1], ['m:2026-11', 0.4, 0, 1]])
    await assert.rejects(runWithScanSpend(scanCtx(db, 'jc', C, { accountLimits: null }), () => reserveScanSpend('render', () => 0.2)), refusedWith('owner_pool_limit'))
  })
})

bothEngines('#1167 runWithTenantSpend (the tenant paths outside the runner): priced steps count on the account windows, a model call is still refused no_spend_context, and inside a scan it changes nothing', async ({ db }) => {
  await withEnv({ DAZL_OWNER_DAY_MAX_USD: '0.5' }, async () => {
    const h = await runWithTenantSpend(db, A, () => reserveScanSpend('render', () => 0.3))
    assert.ok(h)
    assert.equal((await rows(db, A)).length, 2)
    assert.equal((await rows(db, A))[0][1], 0.3)
    await assert.rejects(runWithTenantSpend(db, A, () => reserveScanSpend('apollo.org', () => 0.3)), refusedWith('owner_pool_limit'))
    await assert.rejects(runWithTenantSpend(db, A, () => reserveScanSpend('llm.anthropic', () => 0.01)), refusedWith('no_spend_context'))
    // an operator-named account: its priced steps count on its own entry (here a 2.0 day), not the default
    await withEnv({ DAZL_RUN_MAX_USD_USERS: `${B}:2` }, async () => {
      await runWithTenantSpend(db, B, () => reserveScanSpend('render', () => 1.5))
      assert.equal((await rows(db, B))[0][1], 1.5)
    })
    // inside a scan the scan's own context decides: its accountLimits (here a larger day) apply, not the tenant default
    await job(db, 'j1', A)
    await runWithScanSpend(scanCtx(db, 'j1', A, { accountLimits: { day: 5, month: 10 } }), () => runWithTenantSpend(db, A, () => reserveScanSpend('render', () => 0.3)))
    // another tenant's work inside A's scan is counted on its own windows, never on A's scan
    const before = (await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd
    await runWithScanSpend(scanCtx(db, 'j1', A, { accountLimits: { day: 5, month: 10 } }), () => runWithTenantSpend(db, 'c'.repeat(32), () => reserveScanSpend('render', () => 0.2)))
    assert.equal((await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd, before)
    assert.equal((await rows(db, 'c'.repeat(32)))[0][1], 0.2)
  })
})

bothEngines('#1167 the SEO index check (a tenant path outside the runner, cron or route): its priced TinyFish searches count on the account windows; an account at its cap sends none', async ({ db }) => {
  const { saveDomain, addKeyword, runIndexChecks } = await import('../lib/seo/indexing.ts')
  const { resetTinyfishState } = await import('../lib/search/tinyfish.ts')
  const { reservePoolWindows } = await import('../lib/llm/spend-pool.ts')
  await resetTinyfishState(db)
  let sent = 0
  const f = (async () => { sent++; return new Response(JSON.stringify({ results: [{ url: 'https://acme.com/', title: 't', snippet: 'a long enough snippet for the test', date: '2027-01-01' }] }), { status: 200 }) }) as unknown as typeof fetch
  const env = { TINYFISH_API_KEY: 'tf-key', TINYFISH_ENABLED: '1', DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD: '0.01' }
  await withEnv({ DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD: '0.01', DAZL_OWNER_DAY_MAX_USD: '0.5' }, async () => {
    for (const t of [A, B]) { await saveDomain(db, t, 'acme.com'); await addKeyword(db, t, 'crm'); await addKeyword(db, t, 'sales tool') }
    const out = await runIndexChecks(db, A, { env, fetchImpl: f })
    assert.equal(Array.isArray(out) && out.length, 2)
    assert.equal(sent, 2)
    const a = await rows(db, A)
    assert.equal(a.length, 2); assert.ok(Math.abs((a[0][1] as number) - 0.02) < 1e-9 && a[0][3] === 2, JSON.stringify(a))
    // B is at its day cap: the check sends nothing
    const now = Math.floor(Date.now() / 1000)
    await db.tx(function* (t) { assert.equal(yield* reservePoolWindows(t, B, accountLimits(B), 0.5, now), true) })
    // a manual run refused days before the weekly run is due keeps that schedule (never pulled forward); then the due run back-offs
    await db.run('UPDATE seo_index_configs SET next_run_at = ? WHERE tenant_id = ?', [now + 5 * 86400, B])
    assert.equal(await runIndexChecks(db, B, { env, fetchImpl: f }), 'spend_cap')
    assert.equal(Number((await db.get<{ next_run_at: unknown }>('SELECT next_run_at FROM seo_index_configs WHERE tenant_id = ?', [B]))?.next_run_at), now + 5 * 86400)
    await db.run('UPDATE seo_index_configs SET next_run_at = NULL WHERE tenant_id = ?', [B])
    const outB = await runIndexChecks(db, B, { env, fetchImpl: f })
    assert.equal(sent, 2, 'no search sent for an account at its cap')
    assert.equal(outB, 'spend_cap')
    const runs = await db.get<{ n: unknown }>('SELECT coalesce(sum(searches), 0) AS n FROM seo_index_runs WHERE tenant_id = ?', [B])
    assert.equal(Number(runs?.n), 0, "this week's searches are given back: nothing was sent")
    const cfg = await db.get<{ next_run_at: unknown }>('SELECT next_run_at FROM seo_index_configs WHERE tenant_id = ?', [B])
    assert.ok(Number(cfg?.next_run_at) >= now + 3500, 'retried in an hour, not on every tick')
    // a spend refusal that is NOT the account cap (a malformed price) is a fault: it throws, is never 'spend_cap', and gives the slot back
    const C = 'c'.repeat(32)
    await saveDomain(db, C, 'acme.com'); await addKeyword(db, C, 'crm')
    await assert.rejects(runIndexChecks(db, C, { env: { ...env, DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD: 'abc' }, fetchImpl: f }), refusedWith('price_invalid'))
    assert.equal(sent, 2)
    const runsC = await db.get<{ n: unknown }>('SELECT coalesce(sum(searches), 0) AS n FROM seo_index_runs WHERE tenant_id = ?', [C])
    assert.equal(Number(runsC?.n), 0)
    const cfgC = await db.get<{ next_run_at: unknown }>('SELECT next_run_at FROM seo_index_configs WHERE tenant_id = ?', [C])
    assert.ok(Number(cfgC?.next_run_at) >= now + 3500, 'a fault backs off an hour too, not every tick')
    // a fault on the SECOND keyword (the store goes away after the first search): the first result is kept, the unsent slot
    // goes back, and the fault is reported (captureError), never swallowed as a short batch
    const { setErrorSinks } = await import('../lib/ops/errors.ts')
    const D = 'd'.repeat(32)
    await saveDomain(db, D, 'acme.com'); await addKeyword(db, D, 'crm'); await addKeyword(db, D, 'sales tool')
    const seen: string[] = []
    const restore = setErrorSinks([r => { seen.push(`${r.where}:${r.error.message}`) }])
    let first = true
    const g = (async (u: RequestInfo | URL) => { if (first) { first = false; await db.run('ALTER TABLE tenant_spend_pools RENAME TO tenant_spend_pools_gone') } return f(u) }) as typeof fetch
    try {
      const outD = await runIndexChecks(db, D, { env, fetchImpl: g })
      assert.ok(Array.isArray(outD) && outD.length === 1, JSON.stringify(outD))
    } finally { await db.run('ALTER TABLE tenant_spend_pools_gone RENAME TO tenant_spend_pools'); restore() }
    assert.ok(seen.some(x => x.startsWith('seo:index-checks:') && x.includes('reservation_not_saved')), JSON.stringify(seen))
    const runsD = await db.get<{ n: unknown }>('SELECT coalesce(sum(searches), 0) AS n FROM seo_index_runs WHERE tenant_id = ?', [D])
    assert.equal(Number(runsD?.n), 1, 'the sent search counts; the refused one is given back')
  })
})

bothEngines('#1167 the work-email PDL person match reserves one profile before it is sent: a match counts it, an unbilled 404 gives it back, at the cap nothing is sent', async ({ db }) => {
  const { pdlPersonEnrich } = await import('../lib/enrich/pdl.ts')
  let sent = 0
  const answer = (status: number) => (async () => { sent++; return new Response(JSON.stringify(status === 200 ? { status: 200, data: { full_name: 'Ada Lovelace', work_email: 'ada@acme.com' } } : { status }), { status }) }) as unknown as typeof fetch
  const q = { first: 'Ada', last: 'Lovelace', domain: 'acme.com' }
  await withEnv({ DAZL_OWNER_DAY_MAX_USD: '0.6' }, async () => {
    const hit = await runWithTenantSpend(db, A, () => pdlPersonEnrich('k', q, answer(200), { env: {} }))
    assert.equal(hit.match?.email, 'ada@acme.com')
    const day = async () => (await rows(db, A))[0]
    assert.equal((await day())[1], 0.28); assert.equal((await day())[2], 0, 'reported_usd: models only')
    const miss = await runWithTenantSpend(db, A, () => pdlPersonEnrich('k', q, answer(404), { env: {} }))
    assert.equal(miss.billed, false)
    assert.equal((await day())[1], 0.28, 'the 404 gave its reservation back')
    await runWithTenantSpend(db, A, () => pdlPersonEnrich('k', q, answer(200), { env: {} }))
    assert.equal(sent, 3)
    await assert.rejects(runWithTenantSpend(db, A, () => pdlPersonEnrich('k', q, answer(200), { env: {} })), refusedWith('owner_pool_limit'))
    assert.equal(sent, 3, 'refused before it was sent')
  })
})

bothEngines('#846 a store that does not answer refuses the call (reservation_not_saved), on the account path too', async ({ db }) => {
  await db.run('ALTER TABLE tenant_spend_pools RENAME TO tenant_spend_pools_gone')
  try {
    await assert.rejects(runWithAccountSpend({ db, tenantId: A, limits: { day: 1, month: 2 } }, () => reserveScanSpend('llm.anthropic', () => 0.1)), refusedWith('reservation_not_saved'))
  } finally { await db.run('ALTER TABLE tenant_spend_pools_gone RENAME TO tenant_spend_pools') }
})

// #846 review R4: concurrent reservations of one account on the transport path never pass its cap together: N racing
// reservations of 0.3 against a day cap of 1 admit at most 3, and the stored total stays <= 1. Both engines (Postgres
// in CI), plus two SQLite connections to one file as two instances.
bothEngines('#846 review R4: racing reservations of one account admit at most the cap', async ({ db }) => {
  const one = () => runWithAccountSpend({ db, tenantId: A, limits: { day: 1, month: 10 }, clock: () => T0 }, () => reserveScanSpend('llm.anthropic', () => 0.3))
  const out = await Promise.allSettled(Array.from({ length: 12 }, one))
  assert.equal(out.filter(o => o.status === 'fulfilled').length, 3)
  for (const o of out) if (o.status === 'rejected') assert.ok(refusedWith('owner_pool_limit')(o.reason), String(o.reason))
  const [d] = await rows(db, A)
  assert.ok((d[1] as number) <= 1 + 1e-9 && d[3] === 3, JSON.stringify(d))
})
test('#846 review R4: two SQLite connections to one file (two instances) racing one account admit at most the cap', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
  const Database = (await import('better-sqlite3')).default
  const { migrateSpendPools } = await import('../lib/llm/spend-pool.ts'); const { sqliteDb } = await import('../lib/db/client.ts')
  const dir = mkdtempSync(join(tmpdir(), 'caps-r4-'))
  try {
    const h1 = new Database(join(dir, 'a.db')); h1.pragma('journal_mode = WAL'); h1.pragma('busy_timeout = 5000'); migrateSpendPools(h1)
    const h2 = new Database(join(dir, 'a.db')); h2.pragma('busy_timeout = 5000')
    const [d1, d2] = [sqliteDb(h1), sqliteDb(h2)]
    const out = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => runWithAccountSpend({ db: i % 2 ? d1 : d2, tenantId: A, limits: { day: 1, month: 10 }, clock: () => T0 }, () => reserveScanSpend('llm.anthropic', () => 0.3))))
    assert.equal(out.filter(o => o.status === 'fulfilled').length, 3)
    const [d] = await rows(d2, A)
    assert.ok((d[1] as number) <= 1 + 1e-9 && d[3] === 3, JSON.stringify(d))
    h1.close(); h2.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// #846 review R3: a reservation and a settle of the same scan take their row locks in ONE order - the account's pool
// rows before the scan_jobs row - so a parallel settle and reservation can never deadlock on Postgres.
bothEngines('#846 review R3: reserve and settle both lock tenant_spend_pools before scan_jobs', async ({ db }) => {
  await job(db, 'j9', A)
  const order: string[][] = []
  const rec: Db = { ...db, kind: db.kind, all: db.all.bind(db), get: db.get.bind(db), run: db.run.bind(db), close: db.close.bind(db),
    tx: (body, iso) => db.tx(function* (t) {
      const seen: string[] = []; order.push(seen)
      const g = body(t); let r = g.next()
      while (!r.done) { const m = /^\s*(?:UPDATE|INSERT INTO|DELETE FROM)\s+(tenant_spend_pools|scan_jobs)\b/i.exec(r.value.sql); if (m && !seen.includes(m[1])) seen.push(m[1]); r = g.next(yield r.value) }
      return r.value
    }, iso) }
  const ctx = scanCtx(rec, 'j9', A, { accountLimits: { day: 5, month: 10 } })
  const h = await runWithScanSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.3))
  await h!.settle(0.1)
  assert.deepEqual(order, [['tenant_spend_pools', 'scan_jobs'], ['tenant_spend_pools', 'scan_jobs']], 'reserve, then settle: pool rows first in both')
})

// Review on #1154: the escape hatch out of the account caps is for tests and offline tools only. No module under lib/ or app/ may open it
// (spend-cap.ts, which defines it, excepted), so a product path can never run a model call uncapped.
test('#1154: runWithoutAccountSpend is used by no product module under lib/ or app/', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const f = `${d}/${n}`; return statSync(f).isDirectory() ? (n === 'node_modules' || n === '.next' ? [] : walk(f)) : /\.(ts|tsx|mts)$/.test(n) ? [f] : [] })
  const users = [...walk(`${root}lib`), ...walk(`${root}app`)].filter(f => !f.endsWith('/lib/scan/spend-cap.ts') && readFileSync(f, 'utf8').includes('runWithoutAccountSpend'))
  assert.deepEqual(users, [])
})

// XHawk on #1154: a reservation undone in the same transaction leaves no empty window rows behind; a settle whose window row is gone is an
// accounting failure (it throws, the transaction rolls back, the hold keeps its worst case), never a silent success.
bothEngines('#1154 XHawk: release removes the window rows it leaves empty; settle on a missing window row throws', async ({ db }) => {
  const { reservePoolWindows, releasePoolWindows, settlePoolWindows } = await import('../lib/llm/spend-pool.ts')
  const L = { day: 1, month: 10 }
  await db.tx(function* (t) { const ok = yield* reservePoolWindows(t, A, L, 0.3, T0); assert.equal(ok, true); yield* releasePoolWindows(t, A, L, 0.3, T0) })
  assert.deepEqual(await rows(db, A), [], 'a released reservation leaves the store as it found it')
  await db.tx(function* (t) { yield* reservePoolWindows(t, A, L, 0.3, T0) })
  assert.equal((await rows(db, A)).length, 2)
  await db.tx(function* (t) { yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period LIKE ?', [A, 'd%']) })
  await assert.rejects(db.tx(function* (t) { yield* settlePoolWindows(t, A, L, -0.1, 0.2, T0, T0 + 5) }), /spend_pool_window_missing/)
})

// #1154 XHawk (dcb00cc4): a settle that fails twice must not return as if it landed. Through the transport path (reserve -> call -> settle),
// the pool window row is deleted between reserve and settle: the failure is captured, the attempt makes no further paid request
// (accounting_uncertain), and the scan_spend_calls row stays 'reserved' at its worst case (what the reaper reads).
bothEngines('#1154 XHawk: a scan settle that fails twice is captured and stops the attempt (accounting_uncertain); the call row stays reserved', async ({ db }) => {
  const { setErrorSinks } = await import('../lib/ops/errors.ts')
  await job(db, 'j1', A)
  const ctx = scanCtx(db, 'j1', A, { accountLimits: { day: 5, month: 50 } })
  const h = await runWithScanSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.3))
  assert.ok(h)
  await db.tx(function* (t) { yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period LIKE ?', [A, 'd%']) })
  const seen: string[] = []
  const restore = setErrorSinks([r => { seen.push(r.where) }])
  try { await runWithScanSpend(ctx, () => h!.settle(0.1)) } finally { restore() }
  assert.deepEqual(seen, ['scan-spend-cap:settle'], 'the failure is captured')
  assert.deepEqual((await scanSpendCalls(db, 'j1', A)).map(c => [c.status, c.actual_usd]), [['reserved', null]], 'rolled back: the worst case stands, reserved for the reaper')
  assert.equal((await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd, 0.3)
  await assert.rejects(runWithScanSpend(ctx, () => reserveScanSpend('render', () => 0.01)), refusedWith('accounting_uncertain'))
  await assert.rejects(runWithScanSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.01)), refusedWith('accounting_uncertain'))
  assert.equal((await scanSpendCalls(db, 'j1', A)).length, 1, 'no further reservation was written')
})

bothEngines('#1154 XHawk: an account-path settle that fails twice is captured and the context reserves nothing more (accounting_unsettled)', async ({ db }) => {
  const { setErrorSinks } = await import('../lib/ops/errors.ts')
  const ctx = { db, tenantId: A, limits: { day: 5, month: 50 }, clock: () => T0 }
  const h = await runWithAccountSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.3))
  assert.ok(h)
  await db.tx(function* (t) { yield* t.run('DELETE FROM tenant_spend_pools WHERE tenant_id = ? AND period LIKE ?', [A, 'd%']) })
  const seen: string[] = []
  const restore = setErrorSinks([r => { seen.push(r.where) }])
  try { await runWithAccountSpend(ctx, () => h!.settle(0.1)) } finally { restore() }
  assert.deepEqual(seen, ['account-spend-cap:settle'])
  await assert.rejects(runWithAccountSpend(ctx, () => reserveScanSpend('llm.anthropic', () => 0.01)), refusedWith('accounting_unsettled'))
})

// #1167 item 2: accountLimits is required on a scan context. A context opened without it (a cast, a JS caller, a future helper that
// forgets the field) used to run its model calls under the per-scan cap only, with no error. Now every model call in it is refused.
bothEngines('#1167 a scan context opened WITHOUT accountLimits spends NOTHING (model, search, fetch, render, enrichment: account_limits_missing); null (the PooledGuard path) still lets a model call through the scan cap only', async ({ db }) => {
  await job(db, 'j1', A)
  const bare = { db, jobId: 'j1', tenantId: A, attempt: 1, cap: scanCapConfig({}), clock: () => T0 } as unknown as ScanSpendCtx
  for (const k of ['llm.anthropic', 'llm.openai', 'tinyfish.search', 'tinyfish.fetch', 'render', 'apollo.people', 'pdl.people'] as const)
    await assert.rejects(runWithScanSpend(bare, () => reserveScanSpend(k, () => 0.01)), refusedWith('account_limits_missing'), k)
  assert.equal((await scanSpendRow(db, 'j1', A))!.spend_cap_reserved_usd, 0, 'nothing reserved')
  const pooled = await runWithScanSpend(scanCtx(db, 'j1', A, { accountLimits: null }), () => reserveScanSpend('llm.anthropic', () => 0.01))
  assert.ok(pooled); assert.deepEqual(await rows(db, A), [], 'null: the runner\'s PooledGuard counts the account\'s models, the transport writes no window')
})

// #1167 (owner decision): an account at its day or month cap sends nothing. A paid step that is not itself counted on the windows
// (search, render, enrichment) is refused when a window is already at its cap, in a context where NO model call came first (the
// held-enrichment retry opens such a context). Independent review: the runner tests reach the stop through a refused model call, so
// this pins the window read on its own.
bothEngines('#1167 a window already at its cap refuses search, render and enrichment in a fresh scan context; under the cap they pass; after one refusal the attempt sends nothing', async ({ db }) => {
  const { reservePoolWindows } = await import('../lib/llm/spend-pool.ts'); const { spendAttemptAccountStopped } = await import('../lib/scan/spend-cap.ts')
  const L = { day: 1, month: 10 }
  await job(db, 'j1', A); await job(db, 'j2', B)
  // under the cap: nothing is refused for the windows
  for (const kind of ['tinyfish.search', 'render', 'apollo.people'] as const) assert.ok(await runWithScanSpend(scanCtx(db, 'j1', A, { accountLimits: L }), () => reserveScanSpend(kind, () => 0)), kind)
  // A's day window at its cap (earlier scans of the day)
  await db.tx(function* (t) { assert.equal(yield* reservePoolWindows(t, A, L, 1, T0), true) })
  for (const kind of ['tinyfish.search', 'render', 'apollo.people'] as const) {
    const out = await runWithScanSpend(scanCtx(db, 'j1', A, { accountLimits: L }), async () => {
      await assert.rejects(reserveScanSpend(kind, () => 0), refusedWith('owner_pool_limit'), kind)
      // the attempt is stopped: a later step of ANY kind is refused too, a cheap one included
      await assert.rejects(reserveScanSpend('tinyfish.fetch', () => 0), refusedWith('owner_pool_limit'))
      return spendAttemptAccountStopped()
    })
    assert.equal(out, true, kind)
  }
  const refused = (await scanSpendCalls(db, 'j1', A)).filter(c => c.status === 'refused')
  assert.deepEqual(refused.map(c => `${c.kind}:${c.reason}`).sort(), ['apollo.people:owner_pool_limit', 'render:owner_pool_limit', 'tinyfish.fetch:owner_pool_limit', 'tinyfish.fetch:owner_pool_limit', 'tinyfish.fetch:owner_pool_limit', 'tinyfish.search:owner_pool_limit'], 'every refusal is in the ledger')
  // another account is untouched
  assert.ok(await runWithScanSpend(scanCtx(db, 'j2', B, { accountLimits: L }), () => reserveScanSpend('tinyfish.search', () => 0)))
})
