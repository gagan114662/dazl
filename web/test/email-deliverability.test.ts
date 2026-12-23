import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const childFlag = 'DAZL_READY_1980_CHILD'

if (process.env[childFlag]) {
  test('#1980 Ready counts and Leads display the accepted alternate from the F25 review', async t => {
    const { NextRequest } = await import('next/server')
    const { GET: homeReady } = await import('../app/api/home/ready/route.ts')
    const { GET: leads } = await import('../app/api/leads/route.ts')
    const { heldReason } = await import('../lib/journey.ts')
    const { resultContacts } = await import('../app/app/leads/result-contacts.ts')
    const { approveState } = await import('../lib/scan/lead-card.ts')
    const { publishedEmail } = await import('../lib/outreach/published-email.ts')
    const { holdWords } = await import('../lib/outreach/hold-words.ts')
    const { seedHomeReadyDeliverability } = await import('./helpers/home-ready-deliverability-1833-runtime.mts')
    const db = seedHomeReadyDeliverability(true)
    t.after(() => db.close())

    const homeResponse = await homeReady()
    assert.equal(homeResponse.status, 200)
    const home: import('../lib/outreach/home-ready.ts').HomeReady = await homeResponse.json()
    const readyIds = home.companies.filter(row => row.ready).map(row => row.lead_id)
    assert.equal(home.ready, 3)
    assert.deepEqual(readyIds.sort(), ['alternate', 'ok', 'routing'])
    assert.equal(home.companies.find(row => row.lead_id === 'unknown')?.reason, 'work email not confirmed')
    assert.equal(home.companies.find(row => row.lead_id === 'alternate')?.details?.email, 'dana.reyes@alternate.example')

    const reason = "email can't receive mail"
    const refusedRows = home.companies.filter(row => row.reason === reason)
    assert.deepEqual(refusedRows.map(row => row.lead_id).sort(), ['candidate', 'nomx', 'rejected'])
    assert.ok(refusedRows.every(row => !row.ready && row.details === undefined))
    const group = home.held.find(row => row.reason === reason)
    assert.equal(group?.count, 3)
    assert.equal(holdWords(reason, 1), "email can't receive mail")
    assert.ok(group?.job_id)

    const leadsResponse = await leads(new NextRequest(`http://test/api/leads?job_id=${group.job_id}`))
    assert.equal(leadsResponse.status, 200)
    const run: { leads: (import('../lib/journey.ts').PreviewLead & import('../app/app/leads/result-contacts.ts').ResultContactLead)[] } = await leadsResponse.json()
    assert.deepEqual(Object.fromEntries(run.leads.map(row => [row.id, row.email_cannot_receive_mail])), {
      candidate: true, nomx: true, rejected: true, alternate: false, ok: false, unknown: false, routing: false,
    })
    assert.deepEqual(Object.fromEntries(run.leads.map(row => [row.id, heldReason(row)])), {
      candidate: reason, nomx: reason, rejected: reason, alternate: null, ok: null, routing: null, unknown: 'work email not confirmed',
    })

    const alternate = run.leads.find(row => row.id === 'alternate')
    assert.ok(alternate)
    assert.equal(resultContacts(alternate).email, `dana.reyes@${alternate.company_domain}`)
    assert.deepEqual(run.leads.filter(row => row.legacy_alternate_email).map(row => row.id), ['alternate'])
    assert.equal(publishedEmail(alternate), alternate.contact, 'display does not select a new draft recipient')
    assert.equal(approveState(alternate).ok, false, 'the refused primary still blocks draft approval')

    const prepare = db.prepare.bind(db)
    for (const read of [/SELECT email FROM suppressions WHERE.*\n.*json_each/i, /FROM source_reviews\s+r/i]) {
      const prepareMock = t.mock.method(db, 'prepare', (sql: string) => {
        if (read.test(sql)) throw new Error('recipient evidence read failed')
        return prepare(sql)
      })
      const unavailable = await homeReady()
      assert.equal(unavailable.status, 200)
      const closed: import('../lib/outreach/home-ready.ts').HomeReady = await unavailable.json()
      assert.equal(closed.ready, 0)
      assert.equal(closed.companies.find(row => row.lead_id === 'ok')?.reason, 'work email check unavailable')
      assert.equal(closed.companies.find(row => row.lead_id === 'rejected')?.reason, reason)
      const stillReadable = await leads(new NextRequest(`http://test/api/leads?job_id=${group.job_id}`))
      assert.equal(stillReadable.status, 200)
      const after: typeof run = await stillReadable.json()
      const held = after.leads.find(row => row.id === 'ok')!
      assert.equal(heldReason(held), 'work email check unavailable')
      assert.equal(approveState(held).ok, false)
      prepareMock.mock.restore()
    }
  })
} else {
  test('#1980 refused-mailbox status and F25 display through the real Ready and Leads routes', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, [childFlag]: '1' }
    delete env.NODE_TEST_CONTEXT
    const child = spawnSync(process.execPath, [
      '--no-warnings', '--import', './test/helpers/net-fence.ts',
      '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap',
      '--test', './test/email-deliverability.test.ts',
    ], { cwd: new URL('../', import.meta.url), env, encoding: 'utf8', timeout: 120_000 })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.match(child.stdout, /# pass 1\b/)
  })
}
