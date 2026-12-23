import { test } from 'node:test'
import assert from 'node:assert/strict'
import { outcomes, type OutcomeMsg, type OutcomeReply, type RepliesPage } from '../lib/outcomes.ts'
import type { PreviewLead } from '../lib/journey.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'
import { ownSiteBuyerRows } from './helpers/own-site-buyer.ts'

const hostOf = (id: string) => `dental-${id}.example`
const contactOf = (id: string) => `dana.reyes@${hostOf(id)}`
const lead = (id: string, o: Partial<PreviewLead> = {}): PreviewLead => {
  const host = hostOf(id), contact = contactOf(id)
  return { id, company: `Bright Dental ${id}`, signal: 'Opened a second clinic', source_url: `https://${host}/news/second-clinic`,
    evidence_excerpt: `Bright Dental opened a second clinic. Contact Dana Reyes at ${contact}.`,
    event_date: '2026-10-01', date_status: 'unverified', day_verified: true, review_reason: null, fit: 4, intent: 4, why: 'Opened a clinic',
    icp_match: null, company_domain: host, contact, quarantined_at: null, confidence: 90, human_confirmed_at: null,
    currentness_held: false, window_held: false, enrichments: [...ownSiteBuyerRows(host), routedDomain(host)], ...o }
}
const msg = (id: string, lead_id: string, status: string): OutcomeMsg => ({ id, lead_id, to_email: contactOf(lead_id), subject: 'Hi', status, created_at: 1, sent_at: status === 'sent' ? 2 : null })
const reply = (lead_id: string | null, classification: string): OutcomeReply => ({ gmail_id: `g${lead_id}${classification}`, thread_id: `t${lead_id}${classification}`, lead_id, from_email: 'x@y.example', excerpt: 'e', classification, received_at: 3, company: null, lead_name: null, stopped: null })
const J = 'a'.repeat(24)
const page = (threads: OutcomeReply[], complete = true, needsOwner = threads.length): RepliesPage => ({ threads, complete, needsOwner })

test('sorts one play into opportunities, drafts, approved-unsent, sent, conversations and exceptions', () => {
  const o = outcomes({ jobId: J, scanFailed: null,
    leads: [lead('1'), lead('2'), lead('3', { review_reason: 'identity_mismatch' })],
    messages: [msg('m1', '1', 'draft'), msg('m2', '2', 'approved'), msg('m3', '2', 'sent'), msg('m4', '1', 'uncertain'), msg('other', 'zz', 'draft')],
    replies: page([reply('2', 'positive'), reply('1', 'other'), reply('1', 'opt_out'), reply('2', 'auto'), reply('zz', 'positive'), reply(null, 'positive')]) })
  assert.deepEqual(o.split?.opportunities.map(l => l.id), ['1', '2'])
  assert.deepEqual(o.drafts?.map(m => m.id), ['m1'], 'another play\'s draft is never counted')
  assert.deepEqual(o.approved?.map(m => m.id), ['m2'])
  assert.deepEqual(o.sent?.map(m => m.id), ['m3'])
  assert.deepEqual(o.conversations?.rows.map(r => [r.lead_id, r.classification]), [['2', 'positive'], ['1', 'other']], 'only this play\'s people, and not a no, opt-out or auto-reply')
  assert.equal(o.conversations?.complete, true)
  assert.deepEqual(o.exceptions?.map(e => e.kind), ['send', 'held'])
})

test('what did not load is unknown, never zero; a partial first page reports the server total, not the page size', () => {
  const o = outcomes({ jobId: J, scanFailed: 'Failed', leads: null, messages: null, replies: null })
  assert.equal(o.split, null); assert.equal(o.drafts, null); assert.equal(o.conversations, null); assert.equal(o.exceptions, null)
  const first = Array.from({ length: 3 }, (_, k) => ({ ...reply('1', 'positive'), gmail_id: `g${k}`, thread_id: `t${k}` }))
  const partial = outcomes({ jobId: J, scanFailed: null, leads: [lead('1')], messages: [], replies: page(first, false, 140) })
  assert.equal(partial.conversations?.complete, false)
  assert.equal(partial.conversations?.rows.length, 3)
  assert.equal(partial.conversations?.total, 140)
  const whole = outcomes({ jobId: J, scanFailed: null, leads: [lead('1')], messages: [], replies: page(first) })
  assert.deepEqual([whole.conversations?.complete, whole.conversations?.total], [true, 3])
})

test('a stopped thread never counts as a conversation that needs the owner, unless it is stopped for review', () => {
  const stopped = { ...reply('1', 'positive'), stopped: 'replied' }
  const flagged = { ...reply('1', 'uncertain'), stopped: 'review' }
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1'), lead('2')], messages: [], replies: page([stopped, { ...reply('2', 'other'), stopped: 'opt_out' }, reply('2', 'positive'), flagged]) })
  assert.deepEqual(o.conversations?.rows.map(r => [r.lead_id, r.stopped]), [['2', null], ['1', 'review']])
})

test('approved-but-unsent emails are reported even with zero drafts', () => {
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1')], messages: [msg('a1', '1', 'approved')], replies: page([]) })
  assert.deepEqual(o.drafts, [])
  assert.deepEqual(o.approved?.map(m => m.id), ['a1'])
})

test('two replies in one thread are one conversation; the newest reply decides', () => {
  const r = (gmail_id: string, thread_id: string, classification: string, received_at: number): OutcomeReply => ({ ...reply('1', classification), gmail_id, thread_id, received_at })
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1')], messages: [], replies: page([r('a', 't1', 'positive', 10), r('b', 't1', 'other', 20), r('c', 't2', 'positive', 5), r('d', 't2', 'opt_out', 6)]) })
  assert.deepEqual(o.conversations?.rows.map(x => [x.thread_id, x.gmail_id]), [['t1', 'b']], 't1 counts once (its newest reply); t2 ended with an opt-out')
})

test('a reply held for review (uncertain, thread stopped for review) needs the owner; other stopped threads do not', () => {
  const held = { ...reply('1', 'uncertain'), stopped: 'review' }, opted = { ...reply('2', 'other'), stopped: 'opt_out' }
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1'), lead('2')], messages: [], replies: page([held, opted]) })
  assert.deepEqual(o.conversations?.rows.map(r => [r.lead_id, r.classification]), [['1', 'uncertain']])
})

test('a held reply stays in needs-a-read after a later auto-reply, and on a thread stopped for a weaker reason; settled threads do not', () => {
  const at = (r: OutcomeReply, received_at: number, stopped: string | null) => ({ ...r, received_at, stopped })
  const held = at(reply('1', 'uncertain'), 3, 'review'), laterAuto = { ...at(reply('1', 'auto'), 9, 'review'), gmail_id: 'auto1', thread_id: held.thread_id }
  const reopened = at(reply('2', 'uncertain'), 3, 'reopened'), settled = at(reply('3', 'uncertain'), 3, 'opt_out')
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1'), lead('2'), lead('3')], messages: [], replies: page([held, laterAuto, reopened, settled]) })
  assert.deepEqual(o.conversations?.rows.map(r => r.lead_id).sort(), ['1', '2'])
})

test('a correlated delivery notice held for review (bounce_review) needs the owner, as on the server (#369 totals reconcile)', () => {
  const notice = reply('1', 'bounce_review'), settled = { ...reply('2', 'bounce_review'), stopped: 'bounce' }
  const o = outcomes({ jobId: J, scanFailed: null, leads: [lead('1'), lead('2')], messages: [], replies: page([notice, settled], true, 1) })
  assert.deepEqual(o.conversations?.rows.map(r => [r.lead_id, r.classification]), [['1', 'bounce_review']])
  assert.equal(o.conversations?.total, 1)
})
