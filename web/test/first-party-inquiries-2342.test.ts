import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import type { Db } from '../lib/db/client.ts'
import { readSavedCompany } from '../lib/scan/saved-company.ts'
import { ingest, readCompanyInquiries, recordConfig, signBody } from '../lib/signals/first-party.ts'
import { fpTypeLabel } from '../lib/signals/first-party-labels.ts'
import { domain, savedCompany } from './helpers/company-deal-fixture.ts'
import { bothEngines } from './helpers/engines.ts'

const now = 1_798_366_000
const config = { site_domain: 'seller.test', basis: 'consent', privacy_url: 'https://seller.test/privacy', retention_days: 90 } as const
const page = 'https://seller.test/demo'
const sender = `inquiry@${domain.toUpperCase()}`
const master = randomBytes(32)
const inquiry = (id: string, email = sender, consent = 'granted') => ({
  id, type: 'demo_request', occurred_at: '2026-12-27T09:00:00Z', page_url: `${page}?from=home#form`, consent,
  person: { email, company: 'Self-reported company' },
})

async function hook(db: Db, tenant: string) {
  const secret = await recordConfig(db, tenant, config, tenant, now, master)
  return async (...events: unknown[]) => {
    const body = JSON.stringify({ events })
    const result = await ingest(db, tenant, body, { timestamp: String(now), signature: signBody(secret, now, body) }, now, master)
    assert.equal(result.status, 'ok')
    return result.counts
  }
}

async function matched(db: Db, tenant: string, website = domain) {
  return readCompanyInquiries(db, tenant, website, await readSavedCompany(db, tenant, website))
}

bothEngines('#2342 shows a signed inquiry once on the saved website, and withdraws it without touching the company', async ({ db }) => {
  const tenant = 'active'
  await savedCompany(db, tenant)
  await db.run('UPDATE leads SET company_domain = ?, created_at = ? WHERE id = ?', [`www.${domain}`, now - 60, tenant])
  const post = await hook(db, tenant)
  const read = async () => (await matched(db, tenant, `www.${domain}`)).inquiries

  const event = inquiry('submitted-demo')
  assert.deepEqual(await post(event), { created: 1 })
  assert.deepEqual(await post(event), { duplicate: 1 })
  assert.equal((await matched(db, tenant)).company, 'Example Works')
  assert.deepEqual((await read()).map(row => [fpTypeLabel(row.value), row.source_date, row.source_url]), [['Demo request', '2026-12-27', page]])
  await db.run("UPDATE leads SET company_domain = ? WHERE source_kind = 'first_party'", ['corrected.example'])
  assert.equal((await read()).length, 1)

  assert.deepEqual(await post(inquiry('new-demo')), { attached: 1 })
  assert.equal((await read()).length, 2)
  assert.deepEqual(await post(inquiry('withdraw', sender, 'withdrawn')), { withdrawn: 1 })
  assert.deepEqual(await read(), [])
  assert.equal((await db.get<{ company: string }>('SELECT company FROM leads WHERE id = ?', [tenant]))?.company, 'Example Works')
})

bothEngines('#2342 does not match free mail, denied consent, or account visits on a saved company', async ({ db }) => {
  const tenant = 'known'
  await savedCompany(db, tenant)
  const post = await hook(db, tenant)
  const visit = { id: 'existing-account', type: 'site_visit', occurred_at: '2026-12-27T09:00:00Z', page_url: page, consent: 'granted', account: { domain, basis: 'logged_in_account' } }
  const freeDomains = ['gmail.com', 'fastmail.com']
  assert.deepEqual(await post(inquiry('declined', sender, 'denied'), visit, ...freeDomains.map(mail => inquiry(mail, `inquiry@${mail}`))), { created: 3, not_consented: 1 })
  for (const website of [domain, ...freeDomains]) {
    await db.run('UPDATE leads SET company_domain = ?, created_at = ? WHERE id = ?', [website, now - 60, tenant])
    const result = await matched(db, tenant, website)
    assert.equal(result.company, 'Example Works')
    assert.deepEqual(result.inquiries, [])
  }
})

bothEngines('#2342 requires an independent lead predating receipt in the same workspace', async ({ db }) => {
  await savedCompany(db, 'other')
  await db.run('UPDATE leads SET created_at = ? WHERE id = ?', [now - 60, 'other'])
  const post = await hook(db, 'active')
  assert.deepEqual(await post(inquiry('unknown-company')), { created: 1 })
  assert.deepEqual(await matched(db, 'active'), { company: null, inquiries: [] })
  assert.deepEqual((await matched(db, 'other')).inquiries, [])

  const visit = { id: 'first-party-account', type: 'site_visit', occurred_at: '2026-12-27T09:00:00Z', page_url: page, consent: 'granted', account: { domain, basis: 'logged_in_account' } }
  assert.deepEqual(await post(visit), { created: 1 })
  await db.run("UPDATE leads SET created_at = ? WHERE source_kind = 'first_party'", [now - 60])
  assert.deepEqual(await post(inquiry('after-account-visit')), { attached: 1 })
  assert.deepEqual(await matched(db, 'active'), { company: null, inquiries: [] })

  await savedCompany(db, 'active')
  for (const createdAt of [now, now + 60]) {
    await db.run('UPDATE leads SET created_at = ? WHERE id = ?', [createdAt, 'active'])
    const result = await matched(db, 'active')
    assert.equal(result.company, 'Example Works')
    assert.deepEqual(result.inquiries, [])
  }
})
