import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
const home = read('../app/app/home-results.tsx')
const leads = read('../app/app/leads/leads-client.tsx')
const homeReady = read('../app/api/home/ready/route.ts')

test('#1812: Home and Leads read the same workspace-ready endpoint', () => {
  const path = home.match(/fetch\('(\/api\/home\/ready)'/)?.[1]
  assert.equal(path, '/api/home/ready')
  assert.ok(leads.includes(`fetch('${path}'`))
  assert.match(homeReady, /await homeReady\(user\.tenantId\)/)
  assert.match(leads, /data-testid="leads-overall-total"/)
  assert.match(leads, /ready\.ready/)
  assert.match(leads, /ready\.capped/)
  // one number: leads ready to contact, never rows, companies checked or search counts beside it
  assert.match(leads, /ready to contact/)
  assert.doesNotMatch(leads, /ready\.judged|ready\.window_days/)
})

test('#1812: a full history list offers the older searches control', () => {
  assert.ok(/pastJobs\.length >= 20[\s\S]+?Show older searches with ready leads/.test(leads))
  assert.match(leads, /ready\.scans\.filter\(scan => !listed\.has\(scan\.job_id\)\)/)
})

test('#1812: the sidebar latest-search redirect keeps the workspace total visible', () => {
  const sidebar = read('../app/app/nav.tsx').match(/href: '(\/app\/leads\?latest=1)', label: 'Leads'/)?.[1]
  assert.ok(sidebar, 'sidebar Leads entry')
  const redirect = leads.match(/else (if \(!params\.has\('job_id'\) && params\.get\('latest'\)[\s\S]*?\n      \})/)?.[1]
  assert.ok(redirect, 'latest-search redirect')
  const destinations: string[] = []
  const id = 'a'.repeat(24)
  runInNewContext(redirect, {
    params: new URL(sidebar, 'https://example.com').searchParams,
    jobs: [{ id, status: 'done', lead_count: 1 }],
    window: { location: { replace: (url: string) => destinations.push(url) } },
  })
  assert.deepEqual(destinations, [`/app/leads?job_id=${id}`])
  for (const explicit of ['bad', '', 'b'.repeat(24)]) {
    runInNewContext(redirect, {
      params: new URLSearchParams({ latest: '1', job_id: explicit }),
      jobs: [{ id, status: 'done', lead_count: 1 }],
      window: { location: { replace: () => assert.fail('must not replace an explicit search') } },
    })
  }

  const effect = leads.match(/const \[ready, setReady\][\s\S]*?const \[pastJobs, setPastJobs\]/)?.[0]
  assert.ok(effect, 'workspace count read')
  assert.ok(!effect.includes('if (jobId) return'), 'a search deep link also loads the workspace counts')
  // One clear count: the workspace total leads the list of searches; a single search shows its own ready-to-contact count instead.
  assert.ok(/\{ready && !jobId && \(\s*<p[^>]*data-testid="leads-overall-total"/.test(leads), 'the workspace total leads the searches list')
  assert.match(leads, /data-testid="lead-total"/)
})
