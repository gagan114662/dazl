import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'

const read = (p:string) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('draft uses the typed business, lead name and verified reason without product or fixture identity',()=>{
 const draft=composeDraftCopy({name:'Maya Chen',company:'Harbour Dental',signal:'hiring',signal_kind:'hiring',evidence_excerpt:'Harbour Dental posted an office manager opening',confidence:0.9,human_confirmed_at:null,event_date:'2026-10-14'},'Northstar Bookkeeping','reduce month-end bookkeeping work')
 assert.match(draft.body,/^Hi Maya,/)
 assert.match(draft.body,/Harbour Dental posted an office manager opening/)
 assert.match(draft.body,/At Northstar Bookkeeping,/)
 assert.doesNotMatch(draft.body,/\bdazl\b|Sam Seller|Test User/i)
 assert.ok(draft.body.endsWith('Thanks,\nNorthstar Bookkeeping'),'stored draft signs with the typed business, no test signature')
 const productNamed=composeDraftCopy({name:'Maya Chen',company:'Harbour Dental',signal:'hiring',signal_kind:'hiring',evidence_excerpt:'Harbour Dental posted an office manager opening',confidence:0.9,human_confirmed_at:null,event_date:'2026-10-14'},'dazl','Handle month-end bookkeeping for businesses')
 assert.match(productNamed.body,/We handle month-end bookkeeping for businesses/)
 assert.doesNotMatch(productNamed.body,/\bdazl\b/i,'the software name is never presented as the customer business')
})

test('small screens force lead cards and never render the wide table selection',()=>{
 const leads=read('../app/app/leads/leads-client.tsx')
 assert.match(leads,/matchMedia\('\(max-width: 639px\)'\)/)
 assert.match(leads,/const effectiveLeadsView = compactLeads \? 'cards' : leadsView/)
 assert.match(leads,/data-testid="leads-view-toggle"[^>]*hidden sm:flex|hidden sm:flex[^>]*data-testid="leads-view-toggle"/)
 assert.match(leads,/effectiveLeadsView === 'table'/)
})

test('signed-in pages use the homepage body font and requested layout tokens',()=>{
 const css=read('../app/signed-in-polish.css')
 assert.match(css,/font-family:\s*var\(--font-dazl-body\)/)
 // the look is the home page's own (2026-12-12): no signed-in canvas, line or heading-face override survives here
 assert.doesNotMatch(css,/#fff\b|#e6e8eb|#cbd0d7|--canvas:|--color-dazl-canvas:|--line:/)
 assert.match(css,/\.app-shell h1 \{ font-family: var\(--font-dazl-display\); font-weight: 700;/)
 assert.match(css,/border:\s*1px solid var\(--color-dazl-line\)/)
 assert.match(css,/border-radius:\s*12px/)
 assert.match(css,/--space-grid:\s*8px/)
 assert.match(css,/max-width:\s*1100px/)
 assert.match(css,/@media \(max-width: 639px\)[\s\S]*overflow-x:\s*hidden/)
})
