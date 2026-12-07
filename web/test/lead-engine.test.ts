// GetFoolish/dazl-qa#24: the lead engine as a second source of leads, off unless LEAD_ENGINE_URL and LEAD_ENGINE_TOKEN are both set.
// The client and the adapter that turns one engine search into a DiscoveryRun (lib/lead-engine). Every organisation, person and
// address here is invented; the engine is a scripted fetch and nothing leaves the process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isShown } from '../lib/discover/check.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { MIN_STALE_RUNNING_S } from '../lib/scan/store.ts'
import { ENGINE_REQUEST_TIMEOUT_MS, leadEngineClient, leadEngineConfig } from '../lib/lead-engine/client.ts'
import { ENGINE_POLL_MS, ENGINE_STOP_GRACE_MS, engineCustomer, engineRequest, LeadEngineFailure, runLeadEngine, type EngineRunOptions } from '../lib/lead-engine/run.ts'

import { cfg, emailCheck, engine, phoneCheck, profileCheck, record, SID, TOKEN, view, viewMeasured, viewNoEstimate, withChecks } from './helpers/lead-engine-fixture.ts'

// A copy of an engine answer with some of its fields left out.
const without = (o: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))

// A clock the adapter's own waits move forward, so a test of a ten-minute deadline takes no time.
function clock(start = 1_000_000) {
  let at = start
  return { now: () => at, sleep: async (ms: number) => { at += ms } }
}
const options = (over: Partial<EngineRunOptions> = {}): EngineRunOptions => {
  const c = clock()
  return { customer: 'acct-fixture', request: 'I sell: clinic fit-outs. I want: dental groups opening a clinic.', want: 5, maxUsd: 2.4, deadlineAt: c.now() + 600_000,
    idempotencyKey: 'job-fixture-1', onStarted: () => {}, now: c.now, sleep: c.sleep, ...over }
}

test('the engine is used only when both settings are present', () => {
  assert.equal(leadEngineConfig({}), null)
  assert.equal(leadEngineConfig({ LEAD_ENGINE_URL: 'https://engine.example.test/dazl' }), null)
  assert.equal(leadEngineConfig({ LEAD_ENGINE_TOKEN: TOKEN }), null)
  assert.equal(leadEngineConfig({ LEAD_ENGINE_URL: '  ', LEAD_ENGINE_TOKEN: TOKEN }), null)
  assert.deepEqual(leadEngineConfig({ LEAD_ENGINE_URL: ' https://engine.example.test/dazl/ ', LEAD_ENGINE_TOKEN: ` ${TOKEN} ` }), cfg)
})
test('an address that is not https is not used: the token is never sent in the clear', () => {
  assert.equal(leadEngineConfig({ LEAD_ENGINE_URL: 'http://engine.example.test/dazl', LEAD_ENGINE_TOKEN: TOKEN }), null)
  assert.equal(leadEngineConfig({ LEAD_ENGINE_URL: 'not an address', LEAD_ENGINE_TOKEN: TOKEN }), null)
})

test('the customer sent to the engine is stable for an account and is neither its id, an address nor a name', () => {
  const a = engineCustomer('person@example.com')
  assert.equal(a, engineCustomer('person@example.com'))
  assert.notEqual(a, engineCustomer('other@example.com'))
  assert.match(a, /^acct-[a-f0-9]{32}$/)
  assert.ok(!a.includes('person') && !a.includes('@'))
})
test('the request is what the seller offers, then who they want', () => {
  assert.equal(engineRequest('dental groups opening a clinic.', 'Clinic fit-outs. '), 'I sell: Clinic fit-outs. I want: dental groups opening a clinic.')
  assert.equal(engineRequest('dental groups opening a clinic', null), 'I want: dental groups opening a clinic.')
})

test('a search is started once, with the token, the job as the idempotency key and a bounded size; the id is handed over before polling', async () => {
  const e = engine({ views: [viewMeasured()] })
  const started: string[] = []
  const run = await runLeadEngine(e.client, options({ onStarted: id => { assert.equal(e.calls.length, 1, 'recorded before the first poll'); started.push(id) } }))
  assert.deepEqual(started, [SID])
  const post = e.calls[0]
  assert.equal(post.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(post.headers['idempotency-key'], 'job-fixture-1')
  assert.deepEqual(post.body, { customer: 'acct-fixture', request: 'I sell: clinic fit-outs. I want: dental groups opening a clinic.', mode: 'leads', want: 5 })
  assert.equal(e.posts(), 1)
  assert.equal(run.stop, 'end_turn')
  assert.deepEqual(run.cut_short ?? [], [])
})

test('a lead the engine checked in full is shown, with its dated reason, its person and nothing invented', async () => {
  const run = await runLeadEngine(engine({}).client, options())
  assert.equal(run.leads.length, 1)
  const l = run.leads[0]
  assert.ok(isShown(l))
  assert.equal(l.company, 'Northfield Dental Group')
  assert.equal(l.domain, 'northfield-dental.example.com')
  assert.equal(l.evidence_url, 'https://northfield-dental.example.com/news/second-clinic')
  assert.equal(l.evidence_quote, 'Northfield Dental Group opens its second clinic this spring.')
  assert.equal(l.proof, 'confirmed')
  assert.equal(l.date, '2026-03-03')
  assert.equal(l.date_on_page, true)
  assert.equal(l.date_source, 'page')
  assert.equal(l.person, 'Avery Sample')
  assert.equal(l.title, 'Practice Manager')
  assert.equal(l.person_source_url, 'https://northfield-dental.example.com/team')
  assert.equal(l.email, null)
  assert.deepEqual(l.claim_lacks, [])
})

test('a lead with a condition the engine could not confirm goes to review and says which', async () => {
  const run = await runLeadEngine(engine({ views: [view({ leads: [record({ unconfirmed_requirements: ['has more than 50 staff'] })] })] }).client, options())
  const l = run.leads[0]
  assert.equal(isShown(l), false)
  assert.deepEqual(l.claim_lacks, ['has more than 50 staff'])
  assert.equal(l.confidence, 'low')
  assert.match(l.why, /Not confirmed: has more than 50 staff/)
})
test('a lead whose conditions the engine never assessed is not passed off as meeting them', async () => {
  const unassessed = without(record(), 'unconfirmed_requirements')
  const run = await runLeadEngine(engine({ views: [view({ leads: [unassessed] })] }).client, options())
  assert.equal(isShown(run.leads[0]), false)
  assert.equal(run.leads[0].claim_lacks.length, 1)
})
test('a lead with no dated reason goes to review: its proof is not called confirmed and it carries no date', async () => {
  const noReason = record({ grade: 'fit', reason: { url: '', quote: '', date_text: '' }, fit: { url: 'https://northfield-dental.example.com/about', quote: 'A family dental group with two clinics.' },
    checks: { reason: { ok: false, date_printed: false, stale: null }, person: { ok: true, role_printed: true }, profile: { ok: false }, email: { ok: false, basis: 'none' }, phone: { ok: false } } })
  const run = await runLeadEngine(engine({ views: [view({ leads: [noReason] })] }).client, options())
  const l = run.leads[0]
  assert.equal(isShown(l), false)
  assert.notEqual(l.proof, 'confirmed')
  assert.equal(l.date, null)
  assert.equal(l.signal_date, null)
  assert.equal(l.evidence_url, 'https://northfield-dental.example.com/about')
  assert.equal(l.confidence, 'low')
})
test('a reason the engine checked on its page but did not grade hot is not shown as a reason to make contact', async () => {
  const l = (await runLeadEngine(engine({ views: [view({ leads: [record({ grade: 'fit' })] })] }).client, options())).leads[0]
  assert.equal(isShown(l), false)
  assert.equal(l.confidence, 'low')
  assert.match(l.why, /not graded/)
})
test('a reason the engine marks stale never dates a lead or shows it', async () => {
  const stale = record({ checks: { ...record().checks, reason: { ok: true, date_printed: true, date_certain: true, age_days: 400, date_iso: '2025-02-01', stale: true } } })
  const l = (await runLeadEngine(engine({ views: [view({ leads: [stale] })] }).client, options())).leads[0]
  assert.equal(isShown(l), false)
  assert.equal(l.date, null)
})
// Review findings 7 and 8. The fixtures are the shapes server.py writes: `page` on a published address, basis published /
// derived_confirmed / derived_pattern / none.
const leadOf = async (rec: Record<string, unknown>) => (await runLeadEngine(engine({ views: [view({ leads: [rec] })] }).client, options())).leads[0]
test('an address the engine found published is carried with the page that prints it', async () => {
  const l = await leadOf(withChecks({ email: emailCheck.published }))
  assert.equal(l.email, emailCheck.published.address)
  assert.equal(l.email_source_url, emailCheck.published.page)
})
test('a published address is not carried when its check failed, or without a page that is a web address', async () => {
  for (const email of [{ ...emailCheck.published, ok: false }, { ...emailCheck.published, page: null }, { ...emailCheck.published, page: 'not a link' }, { ...emailCheck.published, address: 'not an address' }]) {
    const l = await leadOf(withChecks({ email }))
    assert.deepEqual([l.email, l.email_source_url], [null, null])
  }
})
test('an address the engine worked out is never the lead\'s email: it has no page, and a guessed one leaves this file nowhere', async () => {
  for (const basis of ['derived_confirmed', 'derived_pattern'] as const) {
    const run = await runLeadEngine(engine({ views: [view({ leads: [withChecks({ email: emailCheck[basis] })] })] }).client, options())
    assert.deepEqual([run.leads[0].email, run.leads[0].email_source_url], [null, null])
    assert.ok(!JSON.stringify(run).includes(emailCheck[basis].address))
  }
})
test('a guessed address (derived_pattern) never raises confidence; a published or a confirmed one does', async () => {
  const rest = { phone: phoneCheck, profile: profileCheck }
  assert.equal((await leadOf(withChecks({ ...rest, email: emailCheck.derived_pattern }))).confidence, 'medium')
  assert.equal((await leadOf(withChecks({ ...rest, email: emailCheck.derived_confirmed }))).confidence, 'high')
  assert.equal((await leadOf(withChecks({ ...rest, email: emailCheck.published }))).confidence, 'high')
  assert.equal((await leadOf(withChecks({ ...rest }))).confidence, 'medium', 'no address at all')
})
test('the engine\'s phone is not carried: a discovered lead has no field for a number with its page', async () => {
  const run = await runLeadEngine(engine({ views: [view({ leads: [withChecks({ phone: phoneCheck })] })] }).client, options())
  assert.ok(!JSON.stringify(run).includes(phoneCheck.number))
})
test('the narrower view a customer token gets maps the same way: not_confirmed and a missing dated reason go to review', async () => {
  const row = (over: Record<string, unknown> = {}) => ({ grade: 'hot', organisation: 'Eastbank Dental', person: 'Robin Placeholder', role: 'Owner', person_page: 'https://eastbank-dental.example.com/team',
    reason: { date: 'March 3, 2026', quote: 'Eastbank Dental is opening a new clinic.', url: 'https://eastbank-dental.example.com/news' }, missing: ['confirmed email', 'phone', 'profile'], ...over })
  const bare = without(row({ organisation: 'Westbank Dental', grade: 'fit', missing: ['dated reason', 'confirmed email', 'phone', 'profile'] }), 'reason')
  const run = await runLeadEngine(engine({ views: [view({ leads: [row(), row({ organisation: 'Midbank Dental', not_confirmed: ['is in Ohio'] }), bare] })] }).client, options())
  assert.deepEqual(run.leads.map(l => [l.company, isShown(l)]), [['Eastbank Dental', true], ['Midbank Dental', false], ['Westbank Dental', false]])
  assert.equal(run.leads[0].person, 'Robin Placeholder')
  assert.equal(run.leads[0].confidence, 'medium', 'a lead that lacks contact details is shown with lower confidence')
  assert.equal(run.leads[0].date, null, 'a date only given as printed text is not turned into a calendar day')
  assert.equal(run.leads[0].date_on_page, false)
})
test('a lead with no page to cite is left out and counted, not stored without proof', async () => {
  const run = await runLeadEngine(engine({ views: [view({ leads: [record(), { organisation: 'No Page Dental', person: { name: 'Sam Example', role: 'Owner', url: 'not a link' }, reason: { url: '', quote: '', date_text: '' }, checks: {} }] })] }).client, options())
  assert.equal(run.leads.length, 1)
  assert.match(run.note ?? '', /1 lead .*left out/)
})

for (const status of ['incomplete', 'stopped'] as const) {
  test(`a search that ended ${status} is a cut-short run that keeps its leads and says the engine's own problems`, async () => {
    const problems = ['researcher 2 ran out of time while still working']
    const run = await runLeadEngine(engine({ views: [view({ status, problems })] }).client, options())
    assert.deepEqual(run.cut_short, [`engine_${status}`])
    assert.equal(run.leads.length, 1)
    assert.match(run.note ?? '', /researcher 2 ran out of time/)
    const oi = outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done')
    assert.equal(oi.partial_sources.length, 1, 'the existing partial-result notice shows')
    assert.match(oi.partial_sources[0], /^search:claude_discover \(/)
  })
}
test('a finished search is not a partial result', async () => {
  const run = await runLeadEngine(engine({}).client, options())
  assert.deepEqual(outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done').partial_sources, [])
})

// Review finding 1: the engine's not_measured list is never empty and its at_least_usd is, in its own words, "a floor, not the cost".
test('a floor is never settled as the cost: with part not measured the run is uncertain even when the engine gives an estimate, and the note says "at least"', async () => {
  const run = await runLeadEngine(engine({}).client, options())
  assert.equal(run.accountingUncertain, true)
  assert.equal(run.stop, 'accounting_uncertain')
  assert.match(run.note ?? '', /at least US\$0\.65/)
  assert.equal(run.leads.length, 1, 'the leads are kept')
})
test('the same with no estimate at all: uncertain, and only the measured part is named as a floor', async () => {
  const run = await runLeadEngine(engine({ views: [viewNoEstimate()] }).client, options())
  assert.equal(run.accountingUncertain, true)
  assert.match(run.note ?? '', /at least US\$0\.40/)
})
test('part of the cost not measured and no estimate given: accounting is uncertain, never a low figure passed off as the cost', async () => {
  const run = await runLeadEngine(engine({ views: [view({ researcher_estimate: { note: 'no prices configured' } })] }).client, options())
  assert.equal(run.accountingUncertain, true)
  assert.equal(run.stop, 'accounting_uncertain')
  assert.equal(run.leads.length, 1, 'the leads are kept')
})
test('a view with no spending figure at all is uncertain too', async () => {
  const bare = without(view(), 'spent_usd', 'researcher_estimate')
  assert.equal((await runLeadEngine(engine({ views: [bare] }).client, options())).accountingUncertain, true)
})
test('everything measured and nothing left out is exact', async () => {
  const run = await runLeadEngine(engine({ views: [viewMeasured()] }).client, options())
  assert.equal(run.usd, 0.4)
  assert.notEqual(run.accountingUncertain, true)
  assert.ok(!/at least/.test(run.note ?? ''))
  // An estimate beside a fully measured total is still not part of the cost.
  assert.equal((await runLeadEngine(engine({ views: [viewMeasured({ researcher_estimate: { at_least_usd: 0.25 } })] }).client, options())).usd, 0.4)
})

test('a job that already started a search polls that search and never starts another', async () => {
  const e = engine({ views: [view({ status: 'running', leads: [] }), view()] })
  let recorded = 0
  const run = await runLeadEngine(e.client, options({ searchId: SID, onStarted: () => { recorded++ } }))
  assert.equal(e.posts(), 0)
  assert.equal(recorded, 0)
  assert.ok(e.calls.every(c => c.path === `/dazl/searches/${SID}`))
  assert.equal(run.leads.length, 1)
})

test('at the deadline the search is stopped and what exists comes back as a cut-short run', async () => {
  const running = view({ status: 'running' })
  const e = engine({ views: [running] })
  const c = clock()
  const run = await runLeadEngine(e.client, options({ now: c.now, sleep: c.sleep, deadlineAt: c.now() + 60_000 }))
  assert.equal(e.stops(), 1, 'stop is asked once')
  assert.deepEqual(run.cut_short, ['engine_deadline'])
  assert.equal(run.leads.length, 1)
  assert.ok(c.now() - 1_000_000 <= 60_000 + ENGINE_STOP_GRACE_MS + ENGINE_POLL_MS, 'it returns within the deadline plus the wait for the stop to land')
  assert.equal(run.accountingUncertain, true, 'a search that had not ended when read has no final cost')
})
test('a search stopped at the deadline that then reports its end is settled on its final figure', async () => {
  const c = clock()
  const e = engine({ views: [viewMeasured({ status: 'running' }), viewMeasured({ status: 'running' }), viewMeasured({ status: 'stopped' })] })
  const run = await runLeadEngine(e.client, options({ now: c.now, sleep: c.sleep, deadlineAt: c.now() + ENGINE_POLL_MS }))
  assert.deepEqual(run.cut_short, ['engine_deadline'])
  assert.equal(run.usd, 0.4)
  assert.notEqual(run.accountingUncertain, true)
})
test('a search whose reported cost reaches what the run may spend is stopped', async () => {
  const dear = view({ status: 'running', spent_usd: { measured_total: 2.5, not_measured: ['x'] }, researcher_estimate: { at_least_usd: 0.1 } })
  const e = engine({ views: [dear, { ...dear, status: 'stopped' }] })
  const run = await runLeadEngine(e.client, options({ maxUsd: 2.4 }))
  assert.equal(e.stops(), 1)
  assert.deepEqual(run.cut_short, ['engine_spend_limit'], 'a stop this run asked for is named as its own, once')
  assert.equal(run.accountingUncertain, true, 'the figure that tripped the stop is a floor, not the cost')
  assert.match(run.note ?? '', /at least US\$2\.60/)
})
test('the floor (measured plus estimate) is what trips the stop, so a search is stopped no later than its measured total alone would', async () => {
  const near = view({ status: 'running', spent_usd: { measured_total: 2.3, not_measured: ['x'] }, researcher_estimate: { at_least_usd: 0.2 } })
  const e = engine({ views: [near, { ...near, status: 'stopped' }] })
  await runLeadEngine(e.client, options({ maxUsd: 2.4 }))
  assert.equal(e.stops(), 1)
})
test('a stop the engine does not take leaves the cost open: uncertain, and said', async () => {
  const c = clock()
  const run = await runLeadEngine(engine({ views: [view({ status: 'running' })], stop: 500 }).client, options({ now: c.now, sleep: c.sleep, deadlineAt: c.now() }))
  assert.equal(run.accountingUncertain, true)
  assert.match(run.note ?? '', /could not be stopped/)
})

for (const [status, spent] of [[401, false], [403, false], [429, false], [500, true], [503, true]] as const) {
  test(`the engine answering ${status} to the start fails the run with that status; ${spent ? 'a search may exist' : 'nothing was started'}`, async () => {
    const e = engine({ start: status })
    await assert.rejects(runLeadEngine(e.client, options()), (err: unknown) => {
      assert.ok(err instanceof LeadEngineFailure)
      assert.equal(err.status, status)
      assert.equal(err.mayHaveSpent, spent)
      assert.ok(!String(err.message).includes(TOKEN) && !String(err.stack).includes(TOKEN))
      return true
    })
  })
}
test('a start that answers without an id is a failure that may have started a search', async () => {
  await assert.rejects(runLeadEngine(engine({ start: { id: 'not hex!' } }).client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.mayHaveSpent === true)
})
test('a start whose answer was lost is asked again with the same idempotency key, so the search is found and not orphaned', async () => {
  let n = 0
  const e = engine({})
  const flaky: typeof fetch = async (input, init) => { if (init?.method === 'POST' && ++n === 1) throw new Error('connection reset'); return e.fetchImpl(input, init) }
  const run = await runLeadEngine(leadEngineClient(cfg, flaky), options())
  assert.equal(n, 2)
  assert.equal(e.calls[0].headers['idempotency-key'], 'job-fixture-1')
  assert.equal(run.leads.length, 1)
})
test('polls that keep failing do not carry the run past its deadline', async () => {
  const c = clock()
  const e = engine({ views: [view({ status: 'running' }), 503] })
  await assert.rejects(runLeadEngine(e.client, options({ now: c.now, sleep: c.sleep, deadlineAt: c.now() + ENGINE_POLL_MS })), (err: unknown) => err instanceof LeadEngineFailure && err.mayHaveSpent === true)
  assert.ok(c.now() - 1_000_000 <= 2 * ENGINE_POLL_MS, 'it gave up at the deadline, not after every allowed miss')
  assert.equal(e.stops(), 1)
})
test('the token turned away while polling fails at once and keeps the charge open', async () => {
  const e = engine({ views: [view({ status: 'running' }), 401] })
  await assert.rejects(runLeadEngine(e.client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.status === 401 && err.mayHaveSpent === true)
})
// Review finding 4: every give-up path that knows the search's id asks the engine to stop it, whatever the engine last answered.
for (const status of [401, 403, 404] as const) {
  test(`giving up on a search after a ${status} on a poll still asks for it to be stopped`, async () => {
    const e = engine({ views: [view({ status: 'running' }), status] })
    await assert.rejects(runLeadEngine(e.client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.status === status)
    assert.equal(e.stops(), 1)
  })
}
// A scripted engine whose start answers differently on each attempt: 'lost' is no answer at all, a number an HTTP status, 'ok' the id.
const starts = (...script: ('lost' | 'ok' | number)[]) => {
  const e = engine({})
  let n = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    if (init?.method !== 'POST' || !String(input).endsWith('/searches')) return e.fetchImpl(input, init)
    const step = script[Math.min(n++, script.length - 1)]
    if (step === 'ok') return e.fetchImpl(input, init)
    e.calls.push({ method: 'POST', path: '/dazl/searches', headers: Object.fromEntries(new Headers(init?.headers).entries()), body: null })
    if (step === 'lost') throw new Error('connection reset')
    return new Response('{}', { status: step, headers: { 'content-type': 'application/json' } })
  }
  return { e, client: leadEngineClient(cfg, fetchImpl) }
}
test('a start the engine failed with a 5xx may have created the search: it is asked once more with the same key, and the search it returns is the one polled', async () => {
  const { e, client } = starts(500, 'ok')
  const started: string[] = []
  const run = await runLeadEngine(client, options({ onStarted: id => { started.push(id) } }))
  assert.equal(e.posts(), 2)
  assert.deepEqual(e.calls.filter(c => c.path === '/dazl/searches').map(c => c.headers['idempotency-key']), ['job-fixture-1', 'job-fixture-1'])
  assert.deepEqual(started, [SID], 'the recovered id is saved, so every later give-up path can stop it')
  assert.equal(run.leads.length, 1)
})
test('a recovered search this run then gives up on is stopped', async () => {
  const { e, client } = starts('lost', 'ok')
  await assert.rejects(runLeadEngine(client, options({ owned: () => 'stopped' })), (err: unknown) => err instanceof LeadEngineFailure && err.abandoned === true)
  assert.equal(e.stops(), 1)
})
for (const script of [['lost', 'lost'], [500, 500], ['lost', 503]] as const) {
  test(`a start that fails twice (${script.join(', ')}) is not asked a third time: a search may exist and its id is unknown`, async () => {
    const { e, client } = starts(...script)
    await assert.rejects(runLeadEngine(client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.mayHaveSpent === true)
    assert.equal(e.posts(), 2)
    assert.equal(e.stops(), 0, 'no id, so no stop can be sent')
  })
}
for (const first of ['lost', 500] as const) {
  test(`a start refused (429) only after an earlier attempt got ${first === 'lost' ? 'no answer' : 'a 500'} is not taken as proof that nothing was started`, async () => {
    const { client } = starts(first, 429)
    await assert.rejects(runLeadEngine(client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.status === 429 && err.mayHaveSpent === true)
  })
}
test('the engine failing a few polls in a row is waited out; failing every poll stops the search and fails the run', async () => {
  const ok = await runLeadEngine(engine({ views: [503, 503, view()] }).client, options())
  assert.equal(ok.leads.length, 1)
  const e = engine({ views: [503] })
  await assert.rejects(runLeadEngine(e.client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.status === 503 && err.mayHaveSpent === true)
  assert.equal(e.stops(), 1, 'the search is asked to stop before the run gives up on it')
})
test('an ended search with no list of leads is an unreadable answer, not an empty result', async () => {
  const noList = without(view(), 'leads')
  await assert.rejects(runLeadEngine(engine({ views: [noList] }).client, options()), (err: unknown) => err instanceof LeadEngineFailure && err.mayHaveSpent === true)
})

test('a scan the person stopped stops its search; a scan another attempt took over leaves the search running for it', async () => {
  const stopped = engine({ views: [view({ status: 'running' })] })
  let n = 0
  await assert.rejects(runLeadEngine(stopped.client, options({ owned: () => (++n > 2 ? 'stopped' : 'yes') })), (err: unknown) => err instanceof LeadEngineFailure && err.abandoned === true)
  assert.equal(stopped.stops(), 1)
  const taken = engine({ views: [view({ status: 'running' })] })
  n = 0
  await assert.rejects(runLeadEngine(taken.client, options({ owned: () => (++n > 2 ? 'taken_over' : 'yes') })), (err: unknown) => err instanceof LeadEngineFailure && err.abandoned === true)
  assert.equal(taken.stops(), 0)
})

test('one wait between polls plus one request fits well inside the window after which a quiet scan is reaped', () => {
  assert.ok(ENGINE_POLL_MS + ENGINE_REQUEST_TIMEOUT_MS <= (MIN_STALE_RUNNING_S * 1000) / 3)
})
