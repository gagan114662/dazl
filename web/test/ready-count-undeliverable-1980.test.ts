import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

if (process.env.DAZL_READY_1980_CHILD) {
  test('#1980 Home holds rejected, no-MX and candidate-verifier refusals', async () => {
    const { seedHomeReadyDeliverability } = await import('./helpers/home-ready-deliverability-1833-runtime.mts')
    const { homeReady } = await import('../lib/outreach/home-ready.ts')
    const db = seedHomeReadyDeliverability(true)
    try {
      const result = await homeReady('A')
      const byId = Object.fromEntries(result.companies.map(company => [company.lead_id, company]))
      assert.deepEqual(['rejected', 'nomx', 'candidate'].map(id => [id, byId[id]?.ready, byId[id]?.reason]), [
        ['rejected', false, "email can't receive mail"],
        ['nomx', false, "email can't receive mail"],
        ['candidate', false, "email can't receive mail"],
      ])
      assert.equal(byId.ok.ready, true, 'accepted mailbox control')
      assert.equal(byId.routing.ready, true, 'mail routing control')
      assert.equal(byId.unknown.ready, false, '#1980: an unchecked mailbox cannot count as Ready')
      assert.equal(byId.alternate.ready, true, 'accepted published alternate')
    } finally {
      db.close()
    }
  })
} else {
  test('#1980 an accepted technical-support inbox cannot clear a refused sales contact', async () => {
    const { publishedAddressRefused } = await import('../lib/journey.ts')
    const { contextLabel } = await import('../lib/outreach/contact-context.ts')
    const source_url = 'https://workshop.example/contact'
    const contact = 'rowan@workshop.example'
    const alternate = 'hello@workshop.example'
    const row = (kind: string, value: string, label: string | null = null) => ({
      connector: 'sitecrawl', kind, value, label, source_url,
    })
    const retrieved_at = Math.floor(Date.now() / 1000)
    const checks = [row('deliverability', `${contact}|rejected`), row('deliverability', `${alternate}|accepted`)].map(e => ({ ...e, retrieved_at }))
    const refusedWith = (...excerpts: string[]) => publishedAddressRefused({
      contact, source_url, evidence_excerpt: null,
      enrichments: [...checks, ...excerpts.map(excerpt => row('email', alternate, contextLabel({ excerpt, source_url })))],
    })
    assert.equal(refusedWith('Email us for technical support'), true)
    assert.equal(refusedWith('Contact us', 'Email us for technical support'), true)
    assert.equal(refusedWith('Contact us for business inquiries'), false)
  })
  test('#1980 a domain-only MX result cannot clear a mailbox rejection', async () => {
    const { deliverabilityBlocked } = await import('../lib/outreach/contact-route.ts')
    const email = 'rowan@workshop.example'
    const check = (value: string, retrieved_at: number) => ({ connector: 'scan:deliverability', kind: 'deliverability', value, retrieved_at })
    const rejected = check(`${email}|rejected`, 100)
    const domain = check('@workshop.example|mx_found', 101)
    assert.equal(deliverabilityBlocked(email, [rejected, domain]), true)
    assert.equal(deliverabilityBlocked(email, [rejected, domain, check(`${email}|accepted`, 102)]), false)
  })
  test('#1980 Ready holds and controls through the real Home store', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, DAZL_READY_1980_CHILD: '1' }
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, [
      '--no-warnings', '--import', './test/helpers/net-fence.ts',
      '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap',
      '--test', './test/ready-count-undeliverable-1980.test.ts',
    ], { cwd: new URL('../', import.meta.url), env, encoding: 'utf8', timeout: 120_000 })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /# pass 1/)
  })
}
