// #1043: the competitors a workspace saved are excluded on the active search path. The matcher is exact on the saved name
// or its website, so a short saved name never hides a different company that merely contains it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { savedCompetitor } from '../lib/scan/competitor-hold.ts'

// The competitor names in the issue's own example list.
const SAVED = ['Apollo.io', 'ZoomInfo', 'Gojiberry', 'Common Room', 'UserGems', 'Cognism']

test('#1043 a saved competitor is matched by its name or its website', () => {
  assert.equal(savedCompetitor(SAVED, { company: 'ZoomInfo', company_domain: 'zoominfo.com' }), 'ZoomInfo')
  assert.equal(savedCompetitor(SAVED, { company: 'ZoomInfo Technologies', company_domain: 'www.zoominfo.com' }), 'ZoomInfo', 'the site decides when the legal name is longer')
  assert.equal(savedCompetitor(SAVED, { company: 'Zoominfo Inc.', company_domain: null }), 'ZoomInfo', 'case and legal suffix')
  assert.equal(savedCompetitor(SAVED, { company: 'Common Room', company_domain: null }), 'Common Room')
  assert.equal(savedCompetitor(SAVED, { company: 'Apollo', company_domain: 'https://app.apollo.io/pricing' }), 'Apollo.io', 'a subdomain of the saved site')
  assert.equal(savedCompetitor(SAVED, { company: 'Apollo.io', company_domain: null }), 'Apollo.io')
  assert.equal(savedCompetitor(['zoominfo.com'], { company: 'ZoomInfo', company_domain: null }), 'zoominfo.com', 'a saved site names the company when the lead has no site')
  assert.equal(savedCompetitor(['https://www.zoominfo.com/pricing?x=1'], { company: 'ZoomInfo Inc.', company_domain: null }), 'https://www.zoominfo.com/pricing?x=1', 'a saved address with a path')
  assert.equal(savedCompetitor(['三菱'], { company: '三菱', company_domain: null }), '三菱', 'a name in another script')
  assert.equal(savedCompetitor(['zz.example'], { company: 'ZZ', company_domain: 'www.zz.example' }), 'zz.example', 'a two-letter site is still a site')
  assert.equal(savedCompetitor(['Café Société'], { company: 'Cafe Societe Ltd', company_domain: null }), 'Café Société', 'accents')
})

test('#1043 a different company that only contains a saved name is not hidden', () => {
  assert.equal(savedCompetitor(SAVED, { company: 'Apollo Dental Group', company_domain: 'apollodental.ca' }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'The Common Room Cafe', company_domain: 'commonroomcafe.co.uk' }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'Cognism Recruiting Partners', company_domain: null }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'Northwind Traders', company_domain: 'notzoominfo.com' }), null, 'a host that only ends with the letters')
  // review round 1: a site that only shares a label, a legal form inside a name, and a bare domain ending
  assert.equal(savedCompetitor(SAVED, { company: 'Northwind Immobilien', company_domain: 'gojiberry.de' }), null, 'another company on a site with the same label')
  assert.equal(savedCompetitor(SAVED, { company: 'Gojiberry Immobilien', company_domain: 'immobilien.example.de' }), null, 'the same first word on another site')
  assert.equal(savedCompetitor(['Acme'], { company: 'Other', company_domain: 'acme.example.net' }), null)
  assert.equal(savedCompetitor(['AB Tasty'], { company: 'Tasty Inc', company_domain: null }), null, 'a legal form is dropped only at the end')
  assert.equal(savedCompetitor(['Company Folders'], { company: 'Folders', company_domain: null }), null)
  assert.equal(savedCompetitor(['AB Foods'], { company: 'Foods Ltd', company_domain: null }), null)
  assert.equal(savedCompetitor(['co.uk', 'com.au'], { company: 'Northwind', company_domain: 'northwind.co.uk' }), null, 'a domain ending is not a website')
  assert.equal(savedCompetitor(['apollo.io'], { company: 'Apollo', company_domain: 'apollo.example.ca' }), null, 'a lead with its own site is told by the site')
  assert.equal(savedCompetitor(['三菱'], { company: '三菱電機', company_domain: null }), null)
  assert.equal(savedCompetitor([], { company: 'ZoomInfo', company_domain: 'zoominfo.com' }), null, 'no saved list')
  assert.equal(savedCompetitor(['', ' ', 'x'], { company: 'X', company_domain: null }), null, 'blank and one-letter entries match nothing')
})

test('#1043 the search account hold reads the saved list', () => {
  const runner = readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.match(runner, /listCompetitors\(db, job\.user_id\)/)
  assert.match(runner, /if \(savedCompetitor\(competitors, ref\)\) return 'excluded_competitor'/)
})
