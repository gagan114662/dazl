// GetFoolish/dazl-qa#1, what was left after the owner's decision of 2026-12-07 shipped (people who only share a mailbox
// provider each get their own free search). A provider that is not on the built-in list is no longer taken for a company,
// but it is still held to the rule for unknown domains: at most three NEW accounts a day (told "today's free searches are
// fully booked"), and one trial once two accounts each saved a page under the provider's name as their website. Both are
// right for an unknown domain and wrong for a national mailbox or internet provider with millions of unrelated users:
// the fourth freelancer of the day at orange.fr, libero.it, wp.pl, seznam.cz or uol.com.br was refused.
// The providers named here are listed (REGIONAL_MAILBOX_DOMAINS), so they count per account exactly like gmail.com.
// Real admissions on a real store; no provider call.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Db } from '../lib/db/client.ts'
import { admitTrialScan, linkTrialReservation, trialRefusal, CONSUMER_DOMAINS, REGIONAL_MAILBOX_DOMAINS, isMailboxProvider } from '../lib/billing/trial-budget.ts'
import { bothEngines } from './helpers/engines.ts'

const NOW = 1_800_000_000
const ENV: Record<string, string> = { DAZL_TRIAL_SCAN_RESERVE_USD: '0.30', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '100' }
type U = { id: string; email: string }
let n = 0
const user = async (db: Db, email: string, o: { google?: boolean; website?: string } = {}): Promise<U> => {
  const id = (++n).toString(16).padStart(32, '0')
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt, email_verified_at, website) VALUES (?, ?, 'n', 'b', 'x', 'y', ?, ?)", [id, email, NOW - 60, o.website ?? null])
  if (o.google !== false) await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", [`sub-${id}`, id])
  return { id, email }
}
const scan = (db: Db, u: U) => admitTrialScan(db, u, { env: ENV, now: NOW })
const run = async (db: Db, u: U) => {
  const a = await scan(db, u)
  assert.ok(a.ok, `${u.email}: ${JSON.stringify(a)}`)
  const id = `job${String(++n).padStart(21, '0')}`
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, created_at) VALUES (?, ?, 'b', 'i', 'l', 'running', ?)", [id, u.id, NOW])
  await linkTrialReservation(db, u.id, a.reservation, id)
}

// The regional providers the issue and the launch check name, one or two per country, plus regional spellings of the big ones.
const NAMED = ['libero.it', 'orange.fr', 'wp.pl', 'seznam.cz', 'uol.com.br', 'sapo.pt', 't-online.de', 'bigpond.com', 'btinternet.com', 'comcast.net',
  'yahoo.fr', 'hotmail.fr', 'outlook.de', 'gmx.net', 'pm.me', 'ya.ru', 'bk.ru', 'sina.com', 'daum.net', 'laposte.net', 'o2.pl', 'virgilio.it', 'bol.com.br']
// Already listed before this change: they must stay listed.
const BEFORE = ['gmail.com', 'outlook.com', 'yahoo.com', 'proton.me', 'icloud.com', 'gmx.de', 'web.de', 'mail.ru', 'yandex.ru', 'qq.com', '163.com', 'naver.com']

test('dazl-qa#1 every named shared provider is a mailbox provider; a company domain and a look-alike are not', () => {
  for (const d of [...NAMED, ...BEFORE]) assert.equal(isMailboxProvider(d), true, d)
  for (const d of ['acme-plumbing.example', 'orange.fr.example', 'notorange.fr', 'mail.orange.fr', 'libero.it.evil.example', '']) assert.equal(isMailboxProvider(d), false, d || '(empty)')
})

test('dazl-qa#1 the regional list is well formed: lower-case host names, none repeated from the first list', () => {
  for (const d of REGIONAL_MAILBOX_DOMAINS) {
    assert.match(d, /^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/, d)
    assert.equal(CONSUMER_DOMAINS.has(d), false, `${d} is already in CONSUMER_DOMAINS`)
  }
  assert.ok(REGIONAL_MAILBOX_DOMAINS.size >= NAMED.length)
})

bothEngines('dazl-qa#1 a regional mailbox provider counts per account: the fourth and fifth new person of the day run their search, with Google or a password', async ({ db }) => {
  for (const d of ['orange.fr', 'libero.it', 'wp.pl', 'seznam.cz', 'uol.com.br']) {
    for (const name of ['a', 'b', 'c']) await run(db, await user(db, `${name}@${d}`))
    const fourth = await user(db, `d@${d}`), fifth = await user(db, `e@${d}`, { google: false })
    assert.equal(await trialRefusal(db, fourth, { env: ENV, now: NOW }), null, `${d}: the counter says the fourth account's search would run`)
    assert.equal((await scan(db, fourth)).ok, true, `${d}: the fourth new account of the day, signed in with Google`)
    assert.equal((await scan(db, fifth)).ok, true, `${d}: the fifth, a confirmed password account`)
  }
})

bothEngines('dazl-qa#1 two people who each saved a page under the provider\'s name are not one company', async ({ db }) => {
  const first = await user(db, 'ana@uol.com.br', { website: 'https://ana-fotos.uol.com.br' })
  await run(db, first)
  const second = await user(db, 'rui@uol.com.br', { website: 'https://uol.com.br/rui' })
  assert.equal(await trialRefusal(db, second, { env: ENV, now: NOW }), null)
  assert.equal((await scan(db, second)).ok, true)
})

bothEngines('dazl-qa#1 what a listed provider keeps: one free search per mailbox on the password path', async ({ db }) => {
  await run(db, await user(db, 'ana@orange.fr', { google: false }))
  assert.deepEqual(await scan(db, await user(db, 'ana+two@orange.fr', { google: false })), { ok: false, reason: 'google_required' }, 'a +tag spelling of a mailbox that already searched')
})

bothEngines('dazl-qa#1 a domain that is not listed is unchanged: three new accounts a day, and one trial for a proven company', async ({ db }) => {
  for (const name of ['a', 'b', 'c']) await run(db, await user(db, `${name}@unknown-host.example`))
  assert.deepEqual(await scan(db, await user(db, 'd@unknown-host.example')), { ok: false, reason: 'global_daily_cap' })
  const SITE = 'https://acme-plumbing.example'
  await run(db, await user(db, 'founder@acme-plumbing.example', { website: SITE }))
  assert.deepEqual(await scan(db, await user(db, 'bob@acme-plumbing.example', { website: SITE })), { ok: false, reason: 'domain_used' })
})
