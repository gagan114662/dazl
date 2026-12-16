import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const read=(p:string)=>fs.readFileSync(new URL('../'+p, import.meta.url),'utf8')

test('What you sell saves canonically and refreshes What dazl understands',()=>{
 // What you sell is saved from Settings now (it left Home on 2026-12-12); the save, read-back and refresh signal are the same.
 const start=read('app/app/settings/sells-panel.tsx'), journey=read('app/app/journey.tsx')
 assert.match(start,/POST[\s\S]*\/api\/settings\/profile/)
 assert.match(start,/back\?\.sells !== value/)
 assert.match(start,/profile-updated/)
 assert.match(read('app/app/settings/page.tsx'),/<SellsPanel \/>/)
 assert.match(journey,/addEventListener\('profile-updated',\s*loadProfile\)/)
})

test('draft identity is canonical business profile and shared inboxes stay blocked',()=>{
 const route=read('app/api/outreach/route.ts'), draft=read('lib/outreach/draft-copy.ts')
 assert.match(route,/readBusinessName\(db, user\.tenantId\)/)
 assert.ok(route.indexOf('readBusinessName(db, user.tenantId)') < route.indexOf('user.business_name'))
 assert.match(draft,/Thanks,\$\{/)
 assert.match(route,/only a shared inbox such as info@ or sales@/)
 assert.doesNotMatch(route,/Dazl QA Test 123 Test St/)
})

test('lead results and usage each show one authoritative count',()=>{
 const leads=read('app/app/leads/leads-client.tsx'), plan=read('app/app/settings/plan-panel.tsx')
 assert.match(leads,/data-testid="lead-total"/)
 assert.doesNotMatch(leads,/data-testid="scan-quality"/)
 assert.doesNotMatch(plan,/data-testid="finished-searches"/)
})
