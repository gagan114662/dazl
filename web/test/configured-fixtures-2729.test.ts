import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { setTestAddresses } from '../lib/outreach/sequences.ts'
import { createFirstTouchFixture } from '../lib/scan/first-touch-fixture.ts'
import { fixtureFailureMessage } from '../lib/scan/fixture-action-result.ts'
import { createVerificationFixture } from '../lib/scan/verification-fixture.ts'

const workspace = 'outreach-qa-workspace'
const originalInbox = 'original@outreach.example.test'
const replacementInbox = 'replacement@outreach.example.test'

for (const [name, create] of [['first-touch', createFirstTouchFixture], ['verification', createVerificationFixture]] as const) {
  test(`#2729 ${name} fixture refuses a changed inbox without deleting or replacing its rows`, t => {
    const db = new Database(':memory:')
    const savedInbox = process.env.OUTREACH_TEST_INBOX
    const savedTenant = process.env.OUTREACH_TEST_TENANT_ID
    t.after(() => {
      db.close()
      if (savedInbox === undefined) delete process.env.OUTREACH_TEST_INBOX
      else process.env.OUTREACH_TEST_INBOX = savedInbox
      if (savedTenant === undefined) delete process.env.OUTREACH_TEST_TENANT_ID
      else process.env.OUTREACH_TEST_TENANT_ID = savedTenant
    })
    migrateAllSqlite(db)
    process.env.OUTREACH_TEST_TENANT_ID = workspace
    process.env.OUTREACH_TEST_INBOX = originalInbox
    setTestAddresses(db, workspace, [originalInbox])
    const made = create(db, workspace)
    assert.equal(made.created, true)
    assert.deepEqual(create(db, workspace), { ...made, created: false })

    process.env.OUTREACH_TEST_INBOX = replacementInbox
    setTestAddresses(db, workspace, [replacementInbox])
    const before = db.serialize()
    assert.throws(() => create(db, workspace), { code: 'stale_fixture' })
    assert.ok(db.serialize().equals(before), 'refusing reuse did not change the stored fixture or its related rows')
  })
}

test('#2729 a stale fixture response explains the retired inbox and that the rows were kept', () => {
  assert.equal(fixtureFailureMessage(409, { error: 'stale_fixture' }), 'This fixture uses a previous test inbox. Nothing was changed. Remove the fixture explicitly before creating it again.')
})

for (const [label, extraArgs] of [['Plan only (default)', []], ['Apply (after review)', ['--apply', `--tenant-id=${workspace}`]]] as const) {
  test(`#2729 the documented ${label.startsWith('Plan') ? 'plan' : 'apply'} command delivers the required environment to the loader`, () => {
    const lines = readFileSync(new URL('../scripts/staging-fixture-988.mts', import.meta.url), 'utf8').split('\n')
    const prefix = `//   ${label}:`
    let index = lines.findIndex(line => line.startsWith(prefix))
    assert.notEqual(index, -1, 'the loader command is documented')
    let example = lines[index].slice(prefix.length).trim()
    while (example.endsWith('\\')) {
      const line = lines[++index]
      assert.ok(line?.startsWith('//     '), 'the continued command is documented')
      example += '\n' + line.slice(7)
    }
    const result = spawnSync('bash', ['-c', `
      OUTREACH_TEST_INBOX=$2 OUTREACH_TEST_TENANT_ID=$3 APPLY_TENANT_ID=$3
      DAZL_FIXTURE_DB_IDENTITY=12:34 DAZL_FIXTURE_PROD_DB_IDENTITY=56:78
      runner=$1
      node() {
        "$runner" -e 'console.log(JSON.stringify({
          stage: process.env.DAZL_ENV,
          db: process.env.DB_PATH,
          inbox: process.env.OUTREACH_TEST_INBOX,
          tenant: process.env.OUTREACH_TEST_TENANT_ID,
          stagingIdentity: process.env.DAZL_FIXTURE_DB_IDENTITY,
          productionIdentity: process.env.DAZL_FIXTURE_PROD_DB_IDENTITY,
          args: process.argv.slice(1),
        }))' -- "$@"
      }
      ${example}
    `, 'fixture-example', process.execPath, replacementInbox, workspace], { encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH } })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {
      stage: 'staging', db: '/var/lib/dazl-staging/app.db', inbox: replacementInbox, tenant: workspace,
      stagingIdentity: '12:34', productionIdentity: '56:78',
      args: ['--experimental-strip-types', 'scripts/staging-fixture-988.mts', ...extraArgs],
    })
  })
}
