import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read=(p:string)=>readFileSync(new URL(p,import.meta.url),'utf8')

test('public and signed-in plan pages plainly show the free beta without live payment controls',()=>{
 const pricing=read('../app/pricing/page.tsx')
 const billing=read('../app/app/billing/page.tsx')
 for(const [name,page] of [['pricing',pricing],['billing',billing]]){
  assert.match(page,/Plans and pricing/)
  assert.match(page,/Free during beta|Free beta/)
  assert.match(page,/No credit card required/)
  assert.match(page,/Payments are not available/)
  assert.doesNotMatch(page,/redirect\(|checkout|portal|stripe|card number|buy now/i,`${name} must be informational only`)
 }
 assert.match(billing,/href="\/pricing"/)
 assert.match(billing,/href="\/app"/)
})

test('plans are reached from inside Settings, which stays the current menu item on the plan page',()=>{
 const nav=read('../app/app/nav.tsx')
 assert.equal(/billing', label|Plans and pricing/.test(nav),false,'no separate plans item in the menu')
 assert.match(nav,/label: 'Settings', icon: 'settings', match: p => p\.startsWith\('\/app\/settings'\) \|\| p === '\/app\/billing'/)
 assert.match(read('../app/app/settings/page.tsx'),/href="\/app\/billing" data-testid="plans-link"/)
})

test('signed-in homepage presents Go to app in both navigation and hero',()=>{
 const home=read('../app/page.tsx')
 assert.match(home,/data-testid="nav-app-cta">Go to app/)
 assert.match(home,/href="\/app"[^>]*>Go to app/)
})
