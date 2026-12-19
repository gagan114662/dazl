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
  assert.equal(savedCompetitor(SAVED, { company: 'Gojiberry AI', company_domain: 'gojiberry.ai' }), 'Gojiberry', "the saved name is the site's own label")
})

test('#1043 a different company that only contains a saved name is not hidden', () => {
  assert.equal(savedCompetitor(SAVED, { company: 'Apollo Dental Group', company_domain: 'apollodental.ca' }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'The Common Room Cafe', company_domain: 'commonroomcafe.co.uk' }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'Cognism Recruiting Partners', company_domain: null }), null)
  assert.equal(savedCompetitor(SAVED, { company: 'Northwind Traders', company_domain: 'notzoominfo.com' }), null, 'a host that only ends with the letters')
  assert.equal(savedCompetitor([], { company: 'ZoomInfo', company_domain: 'zoominfo.com' }), null, 'no saved list')
  assert.equal(savedCompetitor(['', ' ', 'x'], { company: 'X', company_domain: null }), null, 'blank and one-letter entries match nothing')
})

test('#1043 the search account hold reads the saved list', () => {
  const runner = readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.match(runner, /listCompetitors\(db, job\.user_id\)/)
  assert.match(runner, /if \(savedCompetitor\(competitors, ref\)\) return 'excluded_competitor'/)
})
