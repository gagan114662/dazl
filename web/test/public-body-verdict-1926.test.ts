import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

// #1926, lead decision of 2026-12-23: the research verdict decides whether a public body is a buyer. A discovery lead whose name shows
// a public body gets a draft when the qualify step graded it MATCH 80 or more, or when the search asks for that kind of body. One that
// is still refused is not Ready on its card, in the counts or on Home, so nothing offers a draft the draft step then refuses.
// The card, the counts and Home are read through the real Leads and Home routes, as the pages read them.

const childFlag = 'DAZL_PUBLIC_BODY_1926_CHILD'

if (process.env[childFlag]) {
  const { default: Database } = await import('better-sqlite3')
  const { NextRequest } = await import('next/server')
  const { GET: leadsRoute } = await import('../app/api/leads/route.ts')
  const { GET: homeRoute } = await import('../app/api/home/ready/route.ts')
  const { addEnrichment } = await import('../lib/connectors/store.ts')
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { createDraft, OutreachError, saveSettings } = await import('../lib/outreach/service.ts')
  const { leadCardSummary } = await import('../lib/scan/lead-card.ts')
  const { saveMemory } = await import('../lib/memory.ts')
  const { setScanDb, setUser } = await import('./helpers/tenant-route-db.ts')

  const tenant = 'public-body-fixture'
  const scan = 'd'.repeat(24)
  const day = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
  const BODY = 'body', FIRM = 'firm'
  type Db = InstanceType<typeof Database>
  type CardRow = Parameters<typeof leadCardSummary>[0] & { id: string; discover_state: string | null }

  const fixture = (t: { after(fn: () => void): void }, search: { query: string; offer?: string | null; seller?: string | null }, body = 'Town of Exampleton') => {
    const db = new Database(':memory:')
    t.after(() => db.close())
    migrateAllSqlite(db)
    setScanDb(db)
    setUser({ id: tenant, business_name: 'Workspace' })
    db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, offer, status, seller)
      VALUES (?, ?, 'Workspace', 'services', '-', ?, ?, 'running', ?)`).run(scan, tenant, search.query, search.offer ?? null, search.seller === undefined ? 'Commercial fit-outs' : search.seller)
    for (const [id, company, domain] of [[BODY, body, 'exampleton.example'], [FIRM, 'Example Workshops Ltd', 'workshops.example']] as const) {
      db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, event_date,
          event_date_proof, date_status, source_kind, score, confidence, fit, intent, why)
        VALUES (?, ?, 'Sam Example', ?, ?, 'Opening a new community site', ?, 'Opening a new community site', ?, 'page_bound', 'unverified',
          'discover', 85, 85, 4, 4, 'Opening a new site that needs a commercial fit-out this quarter.')`)
        .run(id, scan, company, domain, `https://${domain}/news`, day)
      const enrich = (kind: string, value: string) => addEnrichment(db, tenant, id, {
        connector: 'discover', kind, value, label: kind === 'email' ? 'email verified on source page' : null, confidence: null,
        source_url: `https://${domain}/team`, source_date: day, retrieved_at: 1,
      })
      enrich('person', 'Sam Example, Facilities Manager')
      enrich('email', `sam.example@${domain}`)
      // The run's mail-routing check of the domain: a Ready email needs a positive one (card.ts stateWith).
      enrich('deliverability', `@${domain}|mx_found`)
    }
    db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(scan)
    saveSettings(db, tenant, { sender_name: 'Pat Example', postal_address: '100 Example Road, Exampletown EX 00000' })
    return db
  }
  const grade = (db: Db, id: string, value: string) => addEnrichment(db, tenant, id, {
    connector: 'discover', kind: 'qualification', value, label: 'Qualified against your customer profile', confidence: null,
    source_url: 'https://exampleton.example/about', source_date: day, retrieved_at: 2,
  })
  // What the Leads page and Home show for one lead: its state and Write a message on the Leads card (leads-client.tsx reads both from
  // the Leads route's row), the search's counts, and whether Home's Ready tile counts it.
  async function seen(id: string) {
    const leads = await leadsRoute(new NextRequest(`http://test/api/leads?job_id=${scan}&all=1`))
    assert.equal(leads.status, 200)
    const body = await leads.json() as { leads: CardRow[]; discover_counts: { research: number; ready_email: number } | null }
    const row = body.leads.find(l => l.id === id)
    assert.ok(row, `${id} is on the Leads page`)
    const home = await homeRoute()
    assert.equal(home.status, 200)
    const tile = await home.json() as { companies: { lead_id: string; ready: boolean }[] }
    return { state: row.discover_state, writeMessage: leadCardSummary(row).approve.ok, counts: body.discover_counts, homeReady: tile.companies.find(c => c.lead_id === id)?.ready ?? false }
  }
  const drafts = (db: Db, id: string): string => {
    try { createDraft(db, tenant, id, 'Workspace', { manual: true }); return 'drafted' } catch (e) { if (e instanceof OutreachError) return e.code; throw e }
  }

  test('a public body the search did not ask for and the qualify step did not grade MATCH 80 is not Ready anywhere, and gets no draft', async t => {
    const db = fixture(t, { query: 'Companies opening another site' })
    const body = await seen(BODY)
    assert.equal(body.state, 'research')
    assert.equal(body.writeMessage, false)
    assert.equal(body.homeReady, false)
    assert.equal(body.counts?.research, 1)
    assert.equal(body.counts?.ready_email, 1)
    assert.equal(drafts(db, BODY), 'public_sector_non_buyer')
    // The private company in the same search is unchanged.
    const firm = await seen(FIRM)
    assert.equal(firm.state, 'ready_email')
    assert.equal(firm.writeMessage, true)
    assert.equal(firm.homeReady, true)
    assert.equal(drafts(db, FIRM), 'drafted')
  })

  test('a public body graded MATCH 80 or more is Ready and gets a draft; one graded below 80 stays held', async t => {
    for (const [value, ready] of [['MATCH 85/100: Runs community sites that it fits out itself.', true], ['MATCH 70/100: Runs community sites.', false]] as const) {
      const db = fixture(t, { query: 'Companies opening another site' })
      grade(db, BODY, value)
      const body = await seen(BODY)
      assert.equal(body.state, ready ? 'ready_email' : 'research', value)
      assert.equal(body.writeMessage, ready, value)
      assert.equal(body.homeReady, ready, value)
      assert.equal(body.counts?.ready_email, ready ? 2 : 1, value)
      assert.equal(drafts(db, BODY), ready ? 'drafted' : 'public_sector_non_buyer', value)
    }
  })

  test('a request or an offer that asks for that kind of public body makes it Ready and draftable; one that excludes it does not', async t => {
    const cases: [string, { query: string; offer?: string }, boolean, string?][] = [
      ['request names its kind', { query: 'Towns and private companies opening a new site' }, true],
      ['request names municipalities', { query: 'Municipalities opening a new community site' }, true],
      ['request asks for the public sector', { query: 'Public sector organizations opening a new site' }, true],
      ['offer names its kind', { query: 'Organizations opening a new site', offer: 'Fit-outs for towns and cities' }, true],
      ['request excludes its kind', { query: 'Companies opening a new site, not towns' }, false],
      ['request excludes its kind after naming it', { query: 'Companies opening a new site. Towns are excluded' }, false],
      ['request names another kind', { query: 'Hospitals opening a new site' }, false],
      ['request uses the kind as a place', { query: 'Software companies in the city opening a new site' }, false, 'City of Exampleton'],
      ['request uses the kind as a describing word', { query: 'Small town businesses opening a new site' }, false],
      ['request names the kind as where buyers are', { query: 'Shops in towns across the county opening a new site' }, false],
    ]
    for (const [name, search, ready, company] of cases) {
      const db = fixture(t, search, company)
      const body = await seen(BODY)
      assert.equal(body.state, ready ? 'ready_email' : 'research', name)
      assert.equal(body.writeMessage, ready, name)
      assert.equal(body.counts?.ready_email, ready ? 2 : 1, name)
      assert.equal(body.homeReady, ready, name)
      assert.equal(drafts(db, BODY), ready ? 'drafted' : 'public_sector_non_buyer', name)
    }
  })

  // Review of this change: the draft states the workspace's Memory offer when its search has none, and an offer that asks for public
  // bodies let such a body be drafted before this change (the #1792 offer rule). Kept only in Memory, it still does.
  test('an offer kept only in the workspace Memory that asks for that kind of public body still lets it be drafted', async t => {
    const db = fixture(t, { query: 'Organizations opening a new site', seller: null })
    saveMemory(db, tenant, { positioning: 'Commercial fit-outs for municipalities' })
    assert.equal(drafts(db, BODY), 'drafted')
  })
} else {
  test('#1926 public bodies through the real Leads and Home routes and the draft step', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, [childFlag]: '1' }
    delete env.NODE_TEST_CONTEXT
    const child = spawnSync(process.execPath, [
      '--no-warnings', '--import', './test/helpers/net-fence.ts',
      '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap',
      '--test', './test/public-body-verdict-1926.test.ts',
    ], { cwd: new URL('../', import.meta.url), env, encoding: 'utf8', timeout: 120_000 })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.match(child.stdout, /# pass 4\b/)
  })
}
