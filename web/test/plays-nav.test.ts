// Plays vs Leads navigation (#351). The live audit clicked Plays from a held lead run and landed on /app/leads with
// the latest results. Plays must open the saved-play list (/app/plays: schedule, last/next run, pause/resume/delete);
// Leads opens results. This runs in `npm test` (CI); the rendered click-through is test/ui/plays.ui.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
const nav = read('../app/app/nav.tsx')
const page = read('../app/app/plays/page.tsx')
const client = read('../app/app/plays/plays-client.tsx')
const item = (label: string) => {
  const m = new RegExp(`\\{ href: '([^']+)', label: '${label}', icon: '[a-z]+', match: p => ([^}]+) \\}`).exec(nav)
  assert.ok(m, `the ${label} navigation item exists`)
  return { href: m[1], match: m[2].trim() }
}

test('the main navigation is four items; Leads opens results and Plays is no longer in the menu', () => {
  const leads = item('Leads')
  assert.ok(leads.href.startsWith('/app/leads'), 'Leads opens results')
  assert.equal(nav.includes("label: 'Plays'"), false, 'Plays left the menu on 2026-12-12; its page still answers at /app/plays')
  assert.deepEqual([...nav.matchAll(/label: '([^']+)'/g)].map(m => m[1]), ['Search', 'Leads', 'Inbox', 'Settings'])
})

test('/app/plays renders the saved-play list and never forwards to Leads', () => {
  assert.ok(/import PlaysClient from '\.\/plays-client'/.test(page) && /return <PlaysClient \/>/.test(page), 'the route renders PlaysClient')
  assert.equal(/redirect\(|location\.(replace|assign|href\s*=)|router\.(push|replace)/.test(page + client), false, 'no redirect away from Plays')
  for (const k of ['audience', 'signal', 'schedule', 'last-run', 'next-run']) assert.ok(client.includes(`'${k}'`), `each play shows ${k}`)
  for (const id of ['play-status', 'play-toggle', 'play-delete', 'play-runs-toggle']) assert.ok(client.includes(`"${id}"`), `each play has ${id}`)
  // #1471: the list is GET /api/plays, the one list Home shows too (weekly plays, monitors and searches that ran once)
  assert.ok(client.includes("fetch('/api/plays')"), 'reads the plays from GET /api/plays')
  assert.equal(/fetch\('\/api\/(watch|monitors)'\)/.test(client), false, 'no second list read beside it')
  // pause/resume/delete stay on the watch and monitor routes
  assert.ok(client.includes("fetch('/api/watch', { method: 'POST'"), 'weekly play actions on /api/watch')
  assert.ok(client.includes('fetch(`/api/monitors/${p.id}`'), 'monitor actions on /api/monitors/[id]')
})
