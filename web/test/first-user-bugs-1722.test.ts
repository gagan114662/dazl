import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { playName, widenActions } from '../lib/play-card.ts'

test('#1722 place and signal are one button when both open the same request', () => {
  // GetFoolish/dazl-qa#6: a changed search is a new search on the home page's form, so there is one action, to Leads
  // (which carries the New search link); the label says what to change.
  const q = 'Dental owners in NYC, 90 days, hiring front-desk staff'
  const acts = widenActions(q, { window_days: 90, where: ['NYC'], signals: ['hiring'] })
  assert.deepEqual(acts, [{ label: 'New search with a wider window', href: '/app/leads', testid: 'widen-window' }])
  // No wider window to offer: still one button, for place and signal together.
  assert.deepEqual(widenActions(q, { window_days: 365, where: ['NYC'], signals: ['hiring'] }).map(a => a.label), ['New search with another place or signal'])
  assert.deepEqual(widenActions(q, { window_days: 365, where: ['NYC'] }).map(a => a.label), ['New search with another place or signal'])
})

test('#1722 an industry that already names companies is not doubled', () => {
  const name = playName('x', { summary: '', industries: ['Marketing agencies'], where: ['Toronto'], signals: ['Hiring SDRs'] })
  assert.doesNotMatch(name, /agencies companies/i)
  assert.equal(playName('x', { summary: '', industries: ['SaaS'], where: [], signals: [] }), 'Saas', 'trailing-s industries keep their wording under the no-word-list rule')
  assert.equal(playName('x', { summary: '', industries: ['Marketing agency'], where: [], signals: [] }), 'Marketing agency companies', 'a singular industry still gets the suffix')
  assert.equal(playName('x', { summary: '', industries: ['Fitness'], where: [], signals: [] }), 'Fitness companies', 'a trailing-ss word is not read as plural')
})

test('#1722 Home sender readiness re-reads when the tab is used again', () => {
  for (const f of ['app/app/readiness.tsx', 'app/app/ready-card.tsx']) {
    const s = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    assert.ok(s.includes('subscribeFocusRefresh('), `${f} refreshes sender readiness when the tab is used again`)
  }
  // #1876: the focus and visibility listeners themselves live in one shared, debounced place, so the same read is not fired per panel.
  const shared = readFileSync(new URL('../lib/focus-refresh.ts', import.meta.url), 'utf8')
  assert.ok(shared.includes("addEventListener('focus'") && shared.includes('visibilitychange'), 'the shared listener still refreshes on focus and visibility')
})
