import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { feedbackCode, rejectReason } from '../app/app/leads/reject-reasons.ts'
import { peopleSearchable } from '../lib/people/searchable-holds.ts'

// Exercise the page's real click handlers, including the exact receipts the
// quarantine and confirmation routes send. No server, customer data or email.
const client = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
const handlers = client.slice(client.indexOf('  const [contactMsg,'), client.indexOf('  // Approve on the card'))
const actions = ts.transpileModule(handlers + '\nresult = { confirmReject, quarantine, confirmReview, withdrawConfirm, domainReview, findContact }', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText
const id = 'a'.repeat(24)
type Page = {
  confirmReject(): Promise<void>
  quarantine(leadId: string, release: boolean): Promise<boolean>
  confirmReview(leadId: string): Promise<void>
  withdrawConfirm(leadId: string): Promise<void>
  domainReview(leadId: string, action: 'confirm'): Promise<void>
  findContact(leadId: string): Promise<void>
}

function page(reply: () => Promise<Response>) {
  const states: unknown[] = []
  const lead = { id, company: 'Lakeside', review_reason: 'source_review_required', quarantined_at: null, human_confirmed_at: null }
  const view = { leads: [lead], result: null as unknown, writes: 0 }
  const update = <T>(current: T, value: T | ((v: T) => T)) => typeof value === 'function' ? (value as (v: T) => T)(current) : value
  const scope = {
    result: null, currentView: { marked: false }, approvingRef: { current: new Set() }, jobId: 'job', jobIdRef: { current: 'job' }, leadRead: { current: { jobId: 'job' } },
    leads: [lead], setLeads: (fn: (rows: typeof view.leads) => typeof view.leads) => { view.leads = update(view.leads, fn) },
    setCardResult: (value: unknown) => { view.result = update(view.result, value) },
    rejectReason, feedbackCode, peopleSearchable, uncheckableCause: () => null,
    useRef: (current: unknown) => ({ current }), loadLeads: async () => true,
    useState: (initial: unknown) => {
      const i = states.length
      states[i] = initial ?? { id, why: 'Wrong industry' }
      return [states[i], (value: unknown) => { states[i] = update(states[i], value) }]
    },
    fetch: async () => { view.writes++; return reply() }, AbortSignal,
  }
  const api: Page = runInNewContext(actions, scope)
  return { ...api, view, message: () => (states[0] as Record<string,string>)[id], reason: () => (states[2] as {why: string}|null)?.why }
}

test('#2256 a failed rejection preserves the reason and offers recovery without exposing internal errors', async () => {
  for (const response of [
    async () => { throw new Error('socket-reset') },
    async () => Response.json({ error: 'invalid_feedback_reason' }, { status: 400 }),
    async () => Response.json({ quarantined: false }),
    async () => new Response('<html>Sign in</html>'),
  ]) {
    const row = page(response)
    await row.confirmReject()
    assert.equal(row.reason(), 'Wrong industry')
    assert.equal(row.view.result, null)
    assert.equal(row.view.leads[0].quarantined_at, null)
    assert.match(row.message(), /refresh|try again|choose another reason/i)
    assert.doesNotMatch(row.message(), /invalid_feedback|socket-reset|<html>/)
  }
})

test('#2256 duplicate clicks write once and Undo requires the release receipt', async () => {
  const replies = [true, true, false]
  const row = page(async () => Response.json({ quarantined: replies.shift() }))
  await Promise.all([row.confirmReject(), row.confirmReject()])
  assert.equal(row.view.writes, 1)
  assert.ok(row.view.leads[0].quarantined_at)
  assert.ok(row.view.result)
  await row.quarantine(id, true)
  assert.ok(row.view.leads[0].quarantined_at)
  assert.ok(row.view.result)
  await row.quarantine(id, true)
  assert.equal(row.view.leads[0].quarantined_at, null)
  assert.equal(row.view.result, null)
})

test('#2256 a review needs a matching confirmation, a failed action stays visible on the held row', async () => {
  const row = page(async () => Response.json({ confirmed: false }))
  await row.confirmReview(id)
  assert.equal(row.view.leads[0].review_reason, 'source_review_required')
  assert.equal(row.view.leads[0].human_confirmed_at, null)
  assert.match(row.message(), /refresh|try again/i)
  const actions = client.slice(client.indexOf('data-testid="review-actions"'), client.indexOf('data-testid="monitors"'))
  assert.match(actions, /contactMsg\[l\.id\]/)
  assert.match(actions, /disabled=\{!!contactPending\[l\.id\]\}/)
})

test('#2256 a proxy or server response must not display internal text or invent a website confirmation', async () => {
  const row = page(async () => Response.json({ error: 'provider_unavailable' }, { status: 503 }))
  await row.findContact(id)
  assert.doesNotMatch(row.message(), /provider_unavailable/)
  await row.domainReview(id, 'confirm')
  assert.doesNotMatch(row.message(), /provider_unavailable/)
  const empty = page(async () => Response.json({}))
  await empty.domainReview(id, 'confirm')
  assert.doesNotMatch(empty.message(), /website confirmed/i)
})
