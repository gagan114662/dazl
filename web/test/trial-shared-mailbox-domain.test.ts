// GetFoolish/dazl-qa#1 (owner decision 2026-12-07). Seen on dazl.ai on 2026-12-06: a new account on a shared mailbox
// provider that is not on the built-in list was refused its one free search with domain_used, because another, unrelated
// account at the same provider had already used one. An email domain is held to one trial only when there is evidence it
// is one company's own domain: an account involved saved a business website on that domain, or the two accounts share a
// workspace. With no such evidence the domain counts per account, with the same one-per-mailbox check on the password
// path that the listed consumer domains have. Every money, attempt and sign-in limit is unchanged. Real admissions on a
// real store; no provider call.
import assert from 'node:assert/strict'
import type { Db } from '../lib/db/client.ts'
import { admitTrialScan, admitTrialSiteReadBudget, linkTrialReservation, trialRefusal } from '../lib/billing/trial-budget.ts'
import { bothEngines } from './helpers/engines.ts'

const NOW = 1_800_000_000
const ENV: Record<string, string> = { DAZL_TRIAL_SCAN_RESERVE_USD: '0.30', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10' }
type U = { id: string; email: string }
let n = 0
// google: signed in with Google (the usual three scans). Without it: a confirmed password account (one scan).
const user = async (db: Db, email: string, o: { google?: boolean; website?: string; verified?: boolean } = {}): Promise<U> => {
  const id = (++n).toString(16).padStart(32, '0')
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt, email_verified_at, website) VALUES (?, ?, 'n', 'b', 'x', 'y', ?, ?)",
    [id, email, o.verified === false ? null : NOW - 60, o.website ?? null])
  if (o.google !== false) await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", [`sub-${id}`, id])
  return { id, email }
}
const scan = (db: Db, u: U, env: Record<string, string> = ENV) => admitTrialScan(db, u, { env, now: NOW })
const read = (db: Db, u: U, env: Record<string, string> = ENV) => admitTrialSiteReadBudget(db, u, { env, now: NOW })
// the scan an admission paid for, still running: it holds its attempt
const run = async (db: Db, u: U, a: Awaited<ReturnType<typeof admitTrialScan>>) => {
  assert.ok(a.ok, JSON.stringify(a))
  const id = `job${String(++n).padStart(21, '0')}`
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, created_at) VALUES (?, ?, 'b', 'i', 'l', 'running', ?)", [id, u.id, NOW])
  await linkTrialReservation(db, u.id, a.reservation, id)
}
const USED = { ok: false, reason: 'domain_used' } as const

// The production case: sapo.pt is a Portuguese mailbox provider that is not on the built-in list.
bothEngines('dazl-qa#1 unrelated accounts on a shared mailbox provider that is not on the list each have their own free search and website read', async ({ db }) => {
  const first = await user(db, 'ana@sapo.pt', { website: 'https://anas-bakery.example' })
  await run(db, first, await scan(db, first))
  const second = await user(db, 'rui@sapo.pt'), third = await user(db, 'ines@sapo.pt', { website: 'https://ines-design.example' })
  assert.equal(await trialRefusal(db, second, { env: ENV, now: NOW }), null, 'the counter says the search would run')
  assert.equal((await read(db, second)).ok, true, 'no saved website: the website read is admitted')
  assert.equal((await scan(db, second)).ok, true, 'no saved website: the search is admitted')
  assert.equal((await scan(db, third)).ok, true, 'a website of its own, on another domain: admitted')
  // other unlisted providers and a university, with a password account as the newcomer
  for (const d of ['shaw.ca', 'btinternet.com', 't-online.de', 'student.uni.example']) {
    const a = await user(db, `one@${d}`), b = await user(db, `two@${d}`, { google: false })
    await run(db, a, await scan(db, a))
    assert.equal((await scan(db, b)).ok, true, `${d}: a second, unrelated account`)
  }
})

bothEngines('dazl-qa#1 a company domain still has one trial: the saved business website of the account that used it, or of the one asking, is the evidence', async ({ db }) => {
  // the first account's website is on its email domain
  const founder = await user(db, 'founder@acme-plumbing.example', { website: 'https://acme-plumbing.example' })
  assert.equal((await read(db, founder)).ok, true)
  const colleague = await user(db, 'bob@Acme-Plumbing.example'), pw = await user(db, 'cat@acme-plumbing.example', { google: false })
  assert.deepEqual(await scan(db, colleague), USED)
  assert.deepEqual(await read(db, colleague), USED)
  assert.deepEqual(await scan(db, pw), USED, 'a password account on a company domain hears domain_used, as before')
  assert.deepEqual(await scan(db, await user(db, 'founder+two@acme-plumbing.example', { google: false })), USED, 'an alias on a company domain hears domain_used, as before')
  assert.equal(await trialRefusal(db, colleague, { env: ENV, now: NOW }), 'domain_used')
  assert.equal((await scan(db, founder)).ok, true, 'the account that started the trial keeps it')
  // the asking account's own website is on the domain; the first account saved none
  const early = await user(db, 'early@roofco.example')
  await run(db, early, await scan(db, early))
  assert.deepEqual(await scan(db, await user(db, 'owner@roofco.example', { website: 'https://roofco.example/about' })), USED)
  assert.equal((await scan(db, await user(db, 'temp@roofco.example'))).ok, true, 'neither saved a website on the domain: no evidence')
  // an account with a website on its own domain is not refused when nobody else at the domain used the trial
  assert.equal((await scan(db, await user(db, 'solo@oneperson.example', { website: 'https://oneperson.example' }))).ok, true)
})

bothEngines('dazl-qa#1 the website is compared by its registrable domain: www, a sub-domain, a path and a bare host count; another domain does not', async ({ db }) => {
  let i = 0
  for (const site of ['https://www.firm.example', 'https://shop.eu.firm.example/pricing?x=1', 'HTTPS://Firm.Example/', 'firm.example', 'http://www.firm.example:8080/a#b']) {
    const d = `c${++i}.example`, w = site.replace(/firm\.example/i, d)
    const a = await user(db, `a@${d}`, { website: w }), b = await user(db, `b@${d}`)
    await run(db, a, await scan(db, a))
    assert.deepEqual(await scan(db, b), USED, `${w} is on ${d}`)
  }
  // a mailbox on a sub-domain of the company's site
  const m = await user(db, 'a@mail.subco.example', { website: 'https://subco.example' })
  await run(db, m, await scan(db, m))
  assert.deepEqual(await scan(db, await user(db, 'b@mail.subco.example')), USED)
  // not evidence: another domain, one that only ends or starts the same way, an empty or unusable value
  for (const site of ['https://other.example', 'https://notfirm2.example', 'https://firm2.example.evil.example', 'https://example.com/firm2.example', '', '   ', 'not a url']) {
    const d = `n${++i}.example`, w = site.replaceAll('firm2.example', d)
    const a = await user(db, `a@${d}`, { website: w }), b = await user(db, `b@${d}`, { website: w })
    await run(db, a, await scan(db, a))
    assert.equal((await scan(db, b)).ok, true, `"${w}" is not on ${d}`)
  }
})

bothEngines('dazl-qa#1 accounts that share a workspace share one trial, whatever their websites', async ({ db }) => {
  const a = await user(db, 'a@teamco.example'), b = await user(db, 'b@teamco.example'), c = await user(db, 'c@teamco.example')
  await run(db, a, await scan(db, a))
  await db.run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES ('team-1', 'Team', 'team', ?, ?)", [a.id, NOW])
  for (const [u, role] of [[a, 'owner'], [b, 'operator']] as const) await db.run('INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, ?, ?)', ['team-1', u.id, role, NOW])
  assert.deepEqual(await scan(db, b), USED, 'a member of the same workspace')
  assert.equal((await scan(db, c)).ok, true, 'not in the workspace, no website: no evidence')
})

bothEngines('dazl-qa#1 a listed consumer domain behaves as before: per account, one per mailbox on the password path, whatever website is saved', async ({ db }) => {
  const g1 = await user(db, 'one@gmail.com', { website: 'https://gmail.com' }), g2 = await user(db, 'two@gmail.com', { website: 'https://www.gmail.com' })
  await run(db, g1, await scan(db, g1))
  assert.equal((await scan(db, g2)).ok, true, 'a website on gmail.com does not make gmail.com a company')
  const pw = await user(db, 'Pat.Smith@gmail.com', { google: false })
  await run(db, pw, await scan(db, pw))
  for (const alias of ['patsmith+two@gmail.com', 'p.a.t.smith@googlemail.com'])
    assert.deepEqual(await scan(db, await user(db, alias, { google: false })), { ok: false, reason: 'google_required' }, `${alias} is the same mailbox`)
  assert.equal((await scan(db, await user(db, 'someone.else@gmail.com', { google: false }))).ok, true)
})

bothEngines('dazl-qa#1 on the password path, +tag spellings of one mailbox at an unlisted domain are one mailbox: no second free search', async ({ db }) => {
  const pw = await user(db, 'joao@sapo.pt', { google: false })
  await run(db, pw, await scan(db, pw))
  for (const alias of ['joao+2@sapo.pt', 'JOAO+shop@Sapo.pt']) {
    const a = await user(db, alias, { google: false })
    assert.deepEqual(await scan(db, a), { ok: false, reason: 'google_required' }, `${alias} is the same mailbox`)
    assert.deepEqual(await read(db, a), { ok: false, reason: 'google_required' }, `${alias}: no website read either`)
  }
  // a Google account's reservation counts too
  const g = await user(db, 'maria@sapo.pt')
  await run(db, g, await scan(db, g))
  assert.deepEqual(await scan(db, await user(db, 'maria+x@sapo.pt', { google: false })), { ok: false, reason: 'google_required' })
  // dots only fold on Gmail: jo.ao is another mailbox, and so is another name
  assert.equal((await scan(db, await user(db, 'jo.ao@sapo.pt', { google: false }))).ok, true)
  assert.equal((await scan(db, await user(db, 'pedro@sapo.pt', { google: false }))).ok, true)
  // an unconfirmed address still needs Google
  assert.deepEqual(await scan(db, await user(db, 'nova@sapo.pt', { google: false, verified: false })), { ok: false, reason: 'google_required' })
})

bothEngines('dazl-qa#1 every other limit still binds an account on an unlisted shared domain', async ({ db }) => {
  const first = await user(db, 'ana@sapo.pt')
  await run(db, first, await scan(db, first))
  const u = await user(db, 'rui@sapo.pt'), pw = await user(db, 'eva@sapo.pt', { google: false })
  assert.deepEqual(await scan(db, u, {}), { ok: false, reason: 'not_configured' })
  assert.deepEqual(await scan(db, u, { ...ENV, DAZL_TRIAL_ACCOUNT_TOTAL_USD: '0.20' }), { ok: false, reason: 'account_total_cap' })
  assert.deepEqual(await scan(db, u, { ...ENV, DAZL_TRIAL_GLOBAL_DAILY_USD: '0.50' }), { ok: false, reason: 'global_daily_cap' }, 'the day already holds the first account\'s 0.30')
  assert.deepEqual(await scan(db, pw, { ...ENV, DAZL_TRIAL_PASSWORD_FIRST_SCAN: '0' }), { ok: false, reason: 'google_required' })
  // three attempts with Google, one without
  const roomy = { ...ENV, DAZL_TRIAL_ACCOUNT_TOTAL_USD: '100' }
  for (let k = 0; k < 3; k++) await run(db, u, await scan(db, u, roomy))
  assert.deepEqual(await scan(db, u, roomy), { ok: false, reason: 'attempts_cap' })
  assert.deepEqual(await read(db, u, roomy), { ok: false, reason: 'attempts_cap' })
  await run(db, pw, await scan(db, pw))
  assert.deepEqual(await scan(db, pw), { ok: false, reason: 'google_required' }, 'one free search without Google')
  // the account total across scans: 0.30 x 3 fits in 1, a fourth reserve would not (the attempts cap is lifted out of the way by QA below)
  const t = await user(db, 'tot@sapo.pt')
  for (let k = 0; k < 2; k++) await run(db, t, await scan(db, t, { ...ENV, DAZL_TRIAL_ACCOUNT_TOTAL_USD: '0.70' }))
  assert.deepEqual(await scan(db, t, { ...ENV, DAZL_TRIAL_ACCOUNT_TOTAL_USD: '0.70' }), { ok: false, reason: 'account_total_cap' })
})

bothEngines('dazl-qa#1 the acceptance account (DAZL_TRIAL_QA_EXEMPT) is unchanged: admitted on a used company domain, still bound by the day ceiling', async ({ db }) => {
  const QA = { ...ENV, DAZL_TRIAL_QA_EXEMPT: 'quest@acme.example' }
  const first = await user(db, 'ann@acme.example', { website: 'https://acme.example' })
  await run(db, first, await scan(db, first))
  const quest = await user(db, 'quest@acme.example', { google: false })
  assert.deepEqual(await scan(db, quest, ENV), USED, 'switch unset: refused like anyone')
  assert.deepEqual(await scan(db, quest, { ...QA, DAZL_TRIAL_GLOBAL_DAILY_USD: '0.50' }), { ok: false, reason: 'global_daily_cap' })
  assert.equal((await scan(db, quest, QA)).ok, true)
})
