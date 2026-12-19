import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { BULK_MAX, toggle, prune, selectAll, runBulk, bulkSummary, draftOne, rejectOne, pushOne, type BulkResult } from '../app/app/leads/leads-bulk.ts'
import { contactGate } from '../app/app/leads/lead-approval.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'

// #1038: the Leads list gets a selection column and a bulk bar (Approve, Reject, Push to CRM). There is NO bulk
// endpoint: every selected lead goes through the same single-lead request the card sends, so the server's sign-in,
// role, tenant, rate-limit and lead checks run once per lead, exactly as for one click. These tests pin that, the
// per-action cap, and the stop on a refusal that would repeat for every remaining lead.
const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const table = read('../app/app/leads/leads-table.tsx')
const bar = read('../app/app/leads/leads-bulk-bar.tsx')
const client = read('../app/app/leads/leads-client.tsx')
const manifest = read('./tenant-isolation-manifest.ts')

const id = (n: number) => n.toString(16).padStart(24, '0')
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
type Call = { url: string; method: string; body: unknown }
function recorder(reply: (c: Call) => Response) {
  const calls: Call[] = []
  const request = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const c = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    calls.push(c)
    return reply(c)
  }) as typeof fetch
  return { calls, request }
}

test('#1038 selection keeps row order, drops rows that left the list, and never exceeds the cap', () => {
  assert.deepEqual(toggle([], 'a'), ['a'])
  assert.deepEqual(toggle(['a', 'b'], 'a'), ['b'], 'a second click unselects')
  assert.deepEqual(prune(['a', 'b', 'c'], ['c', 'a']), ['c', 'a'], 'a row that left the filter or the tab leaves the selection; the rest follow the list order')
  const many = Array.from({ length: BULK_MAX + 7 }, (_, i) => id(i))
  assert.equal(selectAll(many).length, BULK_MAX, 'select-all takes the first rows up to the cap')
  assert.equal(toggle(selectAll(many), many[BULK_MAX]).length, BULK_MAX, 'one more than the cap is not added')
  assert.ok(BULK_MAX <= 20, 'the cap stays inside the tightest per-minute limit of the three single-lead routes (CRM: 20 a minute)')
})

test('#1038 runBulk sends one lead at a time, at most BULK_MAX of them, and reports each result', async () => {
  const ids = Array.from({ length: BULK_MAX + 5 }, (_, i) => id(i))
  let inFlight = 0, peak = 0
  const seen: string[] = []
  const out = await runBulk(ids, async lead => {
    inFlight++; peak = Math.max(peak, inFlight)
    await new Promise(r => setTimeout(r, 1))
    seen.push(lead); inFlight--
    return lead === id(2) ? { ok: false, text: 'This lead is no longer available. Refresh your results.' } : { ok: true, text: 'done' }
  })
  assert.equal(peak, 1, 'never two requests at once')
  assert.deepEqual(seen, ids.slice(0, BULK_MAX), 'in row order, and nothing past the cap is sent')
  assert.equal(out.done.length, BULK_MAX - 1)
  assert.deepEqual(out.failed, [id(2)])
  assert.deepEqual(out.notRun, ids.slice(BULK_MAX), 'the rows over the cap are reported as not attempted')
  assert.equal(out.results[id(2)].text, 'This lead is no longer available. Refresh your results.')
})

test('#1038 runBulk stops at a refusal that would repeat (role, sign-in, rate limit) and when the list changed', async () => {
  const ids = [id(1), id(2), id(3), id(4)]
  let n = 0
  const out = await runBulk(ids, async (): Promise<BulkResult> => ++n === 2 ? { ok: false, text: 'no', stop: true } : { ok: true, text: 'ok' })
  assert.equal(n, 2, 'nothing is sent after the stop')
  assert.deepEqual(out.done, [id(1)]); assert.deepEqual(out.failed, [id(2)]); assert.deepEqual(out.notRun, [id(3), id(4)])
  assert.equal(out.stopped, 'no')
  let sent = 0
  const halted = await runBulk(ids, async () => { sent++; return { ok: true, text: 'ok' } }, { halt: () => sent >= 1 })
  assert.equal(sent, 1, 'a search or tab change stops the rest')
  assert.deepEqual(halted.notRun, ids.slice(1))
  const thrown = await runBulk([id(1)], async () => { throw new Error('socket') })
  assert.equal(thrown.results[id(1)].ok, false, 'a lost response is never counted as done')
})

test('#1038 bulk Reject is the single-lead quarantine request, once per lead', async () => {
  const ok = recorder(() => json(200, { quarantined: true, feedback: null }))
  assert.deepEqual(await rejectOne(id(7), 'Rejected', ok.request), { ok: true, text: 'Rejected' })
  assert.deepEqual(ok.calls, [{ url: `/api/leads/${id(7)}/quarantine`, method: 'POST', body: { reason: 'Rejected' } }])
  // the body the server's role check returns for a viewer (lib/workspace-access.ts denied())
  const viewer = await rejectOne(id(7), 'Rejected', recorder(() => json(403, { error: 'forbidden', needs: 'operate' })).request)
  assert.equal(viewer.ok, false); assert.equal(viewer.stop, true)
  assert.match(viewer.text, /view-only/i, 'a viewer is told why, in words')
  const limited = await rejectOne(id(7), 'Rejected', recorder(() => json(429, { error: 'Too many requests' })).request)
  assert.equal(limited.ok, false); assert.equal(limited.stop, true)
  // another workspace's lead answers Not found, like a lead that does not exist: that row fails, the rest go on
  const foreign = await rejectOne(id(7), 'Rejected', recorder(() => json(404, { error: 'Not found' })).request)
  assert.equal(foreign.ok, false); assert.equal(foreign.stop, undefined)
  const unsure = await rejectOne(id(7), 'Rejected', recorder(() => json(200, {})).request)
  assert.equal(unsure.ok, false, 'a 200 that does not confirm the change is not a success')
  const signedOut = await rejectOne(id(7), 'Rejected', recorder(() => json(401, { error: 'Not signed in' })).request)
  assert.equal(signedOut.stop, true)
})

test('#1038 bulk Approve is the single-lead draft request, with the server refusal in the same words as the card', async () => {
  const ok = recorder(() => json(200, { id: id(99) }))
  assert.deepEqual(await draftOne(id(3), ok.request), { ok: true, text: 'Draft created. Review it before approving.' })
  assert.deepEqual(ok.calls, [{ url: '/api/outreach', method: 'POST', body: { lead_id: id(3) } }], 'never the likely-address form, never a second request')
  const refused = await draftOne(id(3), recorder(() => json(409, { error: 'refused', code: 'no_email_contact' })).request)
  assert.deepEqual(refused, { ok: false, text: 'Find a named work email on the company website before drafting.' })
  const viewer = await draftOne(id(3), recorder(() => json(403, { error: 'forbidden', needs: 'operate' })).request)
  assert.equal(viewer.ok, false); assert.equal(viewer.stop, true); assert.match(viewer.text, /view-only/i)
  const limited = await draftOne(id(3), recorder(() => json(429, { error: 'Too many requests' })).request)
  assert.equal(limited.stop, true)
  const lost = await draftOne(id(3), (async () => { throw new Error('offline') }) as unknown as typeof fetch)
  assert.equal(lost.ok, false)
  assert.match(lost.text, /couldn’t confirm/, 'a lost response is not reported as a draft')
})

test('#1038 bulk Push to CRM is the single-lead push request and keeps each lead\'s own answer', async () => {
  const ok = recorder(() => json(200, { message: 'Created contact 4411' }))
  assert.deepEqual(await pushOne(id(5), ok.request), { ok: true, text: 'Created contact 4411' })
  assert.deepEqual(ok.calls, [{ url: '/api/crm', method: 'POST', body: { action: 'push', lead_id: id(5) } }])
  const failed = await pushOne(id(5), recorder(() => json(502, { error: 'CRM refused the record', outcome: 'failed' })).request)
  assert.deepEqual(failed, { ok: false, text: 'CRM refused the record' })
  const viewer = await pushOne(id(5), recorder(() => json(403, { error: 'forbidden', needs: 'operate' })).request)
  assert.equal(viewer.stop, true)
})

test('#1038 the result line counts what happened and never rounds a failure up', async () => {
  const out = await runBulk([id(1), id(2), id(3)], async lead => lead === id(2) ? { ok: false, text: 'nope' } : { ok: true, text: 'ok' })
  const line = bulkSummary('reject', 3, out.results, out)
  assert.match(line, /^Rejected 2 of 3\./)
  assert.match(line, /1 not changed/)
  const stopped = await runBulk([id(1), id(2)], async () => ({ ok: false, text: 'Your access is view-only.', stop: true }))
  const refused = bulkSummary('approve', 2, stopped.results, stopped)
  assert.match(refused, /0 of 2/)
  assert.match(refused, /Your access is view-only\./, 'the reason it stopped is said once, in the line')
  assert.match(refused, /1 not attempted/)
  assert.match(bulkSummary('approve', 1, { [id(1)]: { ok: true, text: 'x' } }, { ...stopped, stopped: null, notRun: [] }), /Nothing is sent/, 'approving only makes drafts, and the line says so')
})

test('#1038 bulk Approve uses the card\'s own gate: a lead the card would not let you approve is skipped with its reason', () => {
  const base = {
    id: id(1), name: '', company: 'Northgate', signal: 'Opening a second site', source_url: 'https://example.test/news', evidence_excerpt: 'Northgate is opening a second site in March.',
    event_date: '2026-11-02', date_status: 'verified', review_reason: null as string | null, fit: 4, intent: 4, why: null, icp_match: null,
    company_domain: 'northgate.example', contact: 'dana@northgate.example', confidence: 0.9, human_confirmed_at: null,
  }
  // the cited page itself prints the address, so the address has a source a person can open
  const sourced = { ...base, evidence_excerpt: base.evidence_excerpt + ' Contact dana@northgate.example for details.' }
  const held = { ...sourced, review_reason: 'quote_unconfirmed' }
  const gate = (l: typeof base) => { const c = leadCardSummary(l, ''); return contactGate(l, c, false).approval }
  assert.deepEqual(gate(sourced), { ok: true }, 'a lead the card can approve')
  const noSource = gate(base)
  assert.deepEqual(noSource, { ok: false, reason: 'The recipient needs a visible email source before you can approve.' }, 'no visible source for the address: the card disables its button, and bulk skips the lead')
  const heldGate = gate(held)
  assert.equal(heldGate.ok, false)
  assert.match((heldGate as { reason: string }).reason, /could not confirm this lead/)
  // one gate, two callers
  assert.match(client, /contactGate\(l, c, !!lp\)/, 'the card takes its approval from the shared gate')
  assert.match(table, /contactGate\(l, c, !!person\)/, 'and so does the list')
})

test('#1038 the list has a labelled checkbox per row and a select-all, and the bar sits outside the rows', () => {
  assert.match(table, /data-testid="select-all"/)
  assert.match(table, /data-testid="select-lead"/)
  assert.match(table, /aria-label=\{`Select \$\{c\.company\}`\}/, 'each checkbox is named after its company')
  assert.match(table, /className="lead-pick"[^>]*onClick=\{e => e\.stopPropagation\(\)\}/, 'ticking a row does not open the lead')
  assert.match(table, /data-testid="bulk-row-result"/, 'a row that was not changed shows why')
  assert.match(table, /<LeadsBulkBar/)
  assert.doesNotMatch(table, /fetch\(/, 'the list sends nothing itself')
  assert.doesNotMatch(bar, /fetch\(/, 'nor does the bar: it runs the actions the page hands it')
  assert.match(bar, /role="status" aria-live="polite"[^>]*data-testid="bulk-result"/, 'results are announced')
  assert.match(bar, /tabIndex=\{-1\}/, 'and can take focus when the acted-on rows leave the list')
  assert.match(bar, /role="group" aria-label="Actions for selected leads"/)
  assert.match(bar, /runBulk\(/, 'the capped, one-at-a-time runner is the only way an action runs')
  for (const t of ['bulk-approve', 'bulk-reject', 'bulk-reject-confirm', 'bulk-push', 'bulk-clear']) assert.ok(bar.includes(`data-testid="${t}"`), t)
})

test('#1038 no bulk endpoint exists: the page wires the bar to the three single-lead routes, each operate-only and tenant-covered', () => {
  assert.match(client, /bulk=\{/, 'the page hands the list its bulk actions')
  assert.match(client, /draftOne\(/); assert.match(client, /rejectOne\(/); assert.match(client, /pushOne/)
  for (const dir of ['../app/api/leads/bulk', '../app/api/leads/bulk-approve', '../app/api/outreach/bulk', '../app/api/crm/bulk'])
    assert.equal(existsSync(new URL(dir, import.meta.url)), false, dir + ' must not exist')
  for (const route of ["path: 'outreach', method: 'POST'", "path: 'leads/[lead]/quarantine', method: 'POST'", "path: 'crm', method: 'POST'"]) {
    const line = manifest.split('\n').find(l => l.includes(route))
    assert.ok(line, route + ' is in the tenant-isolation manifest')
    assert.match(line!, /role: 'operate'/, route + ' refuses a viewer')
    assert.match(line!, /crossTenant: \{ covered:/, route + ' has a cross-tenant test')
  }
})
