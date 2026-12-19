import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateScan } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { createHiringFeedIntake } from '../lib/scan/job-feed.ts'

const posting = (suffix: string, site: string | null, id: string) => {
  const url = 'https://weworkremotely.com/remote-jobs/' + id
  const link = site ? '&lt;strong&gt;URL:&lt;/strong&gt; &lt;a href="https://' + site + '"&gt;site&lt;/a&gt;' : ''
  return '<item><title>Cloudhill ' + suffix + ': Sales Development Representative</title><guid>' + url + '</guid><description>' + link + '</description></item>'
}

function fixture() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db)
  const read: string[] = []
  const intake = async (items: string[], tenant = 'A') => {
    const result = await createHiringFeedIntake(db, tenant, 'sales-and-marketing', 'sales development', {
      fetchFeed: async () => '<rss><channel>' + items.join('') + '</channel></rss>',
      fetchPage: async url => {
        read.push(url)
        return { title: 'Cloudhill', text: 'Sales Development Representative at Cloudhill', retrievedAt: 1800000000 }
      },
      get: async url => ({ status: 404, body: '', finalUrl: url }), gapMs: 0, env: {},
    })
    await result.crawl
    return result.leads
  }
  return { db, intake, read }
}

test('#1669 two employers sharing a legal stem survive both duplicate guards and remain separate on re-import', async () => {
  const { db, intake, read } = fixture()
  const east = posting('Inc', 'www.east.example', 'east')
  const west = posting('LLC', 'west.example', 'west')
  const alias = posting('Corp', 'east.example', 'alias')
  const rows = await intake([east, west, alias, posting('Inc', null, 'unknown')])
  assert.deepEqual(rows.map(r => r.company), ['Cloudhill Inc', 'Cloudhill LLC'])
  assert.equal(read.length, 2, 'the same site under a different legal suffix is checked once')
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM leads WHERE company_domain IS NULL AND review_reason='source_review_required' AND contact IS NULL").get() as { n: number }).n, 2, 'a stated site is not a verified domain')
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM source_reviews WHERE company_named=1').get() as { n: number }).n, 2, 'the proof check still uses the company name')
  db.prepare("UPDATE leads SET company_domain='redirected.example' WHERE id=?").run(rows[0].lead_id)
  assert.equal((await intake([alias, west, posting('LLC', 'redirected.example', 'redirect')])).length, 0)
  assert.equal(read.length, 2, 'both the original and confirmed site deduplicate before the posting read')
  assert.equal((await intake([west], 'B')).length, 1, 'a different tenant owns a separate history')
  db.close()
})

test('#1669 one saved site and one missing site stay together, legacy records retain their confirmed identity', async () => {
  const { db, intake } = fixture()
  const [row] = await intake([posting('Inc', null, 'legacy')])
  assert.equal((await intake([posting('LLC', 'east.example', 'new')])).length, 0)
  db.prepare("UPDATE leads SET company_domain='east.example' WHERE id=?").run(row.lead_id)
  db.prepare("UPDATE source_reviews SET input_json='{}' WHERE lead_id=?").run(row.lead_id)
  assert.equal((await intake([posting('Corp', null, 'unknown'), posting('Inc', 'www.east.example', 'again')])).length, 0)
  assert.equal((await intake([posting('LLC', 'west.example', 'new-west')])).length, 1)
  db.prepare("UPDATE hiring_feed_crawl SET status='failed',started_at=1").run()
  await intake([posting('Corp', null, 'no-site')])
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM hiring_feed_crawl WHERE started_at=1').get() as { n: number }).n, 2, 'an ambiguous name never triggers either contact read')
  await intake([posting('LLC', 'east.example', 'east-only')])
  assert.deepEqual(db.prepare('SELECT lead_id FROM hiring_feed_crawl WHERE started_at<>1').all(), [{ lead_id: row.lead_id }])
  db.close()
})
