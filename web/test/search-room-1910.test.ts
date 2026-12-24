// #1910 review: how the questions of one search share its budget (lib/search/search-room.ts). A question is let out only when
// what is spent, what the questions still out have set aside and its own worst case fit the budget. One that does not fit beside
// those still out waits for an answer; that wait may never hold another question up, may never be overtaken for ever by
// smaller questions arriving after it, and always ends.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { SearchRoom } = await import('../lib/search/search-room.ts')
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
const alive = () => {}

test('a question that fits is let out at once; one that can never fit beside what is spent is refused at once, as before', async () => {
  const room = new SearchRoom()
  let spent = 0
  const a = await room.take(0.4, () => spent, 1, alive)
  assert.equal(typeof a, 'function')
  assert.equal(await room.take(1.01, () => spent, 1, alive), null, 'larger than the whole budget')
  a!(); spent = 0.7
  assert.equal(await room.take(0.4, () => spent, 1, alive), null, 'nothing out, and it does not fit beside what is spent')
  assert.equal(typeof await room.take(0.3, () => spent, 1, alive), 'function')
  for (const bad of [0, -1, NaN]) assert.equal(await new SearchRoom().take(0.1, () => 0, bad, alive), null, `a budget of ${bad} lets nothing out`)
})

test('a question that fits only once one still out is back waits for it, and says so before it waits', async () => {
  const room = new SearchRoom()
  let spent = 0, told = 0, out = false
  const first = await room.take(0.6, () => spent, 1, alive)
  const second = room.take(0.6, () => spent, 1, alive, () => { told++ }).then(r => { out = true; return r })
  await tick(120)
  assert.equal(out, false, 'it is not let out beside the first: 1.2 of 1.0')
  assert.ok(told >= 1, 'whoever waits on this question was told before it began to wait')
  spent = 0.05; first!()   // the first answer cost five cents of the sixty it had set aside
  assert.equal(typeof await second, 'function')
})

test('the wait ends when nothing is out: let out if it now fits, refused if what came back cost too much', async () => {
  const room = new SearchRoom()
  let spent = 0
  const first = await room.take(0.6, () => spent, 1, alive)
  const second = room.take(0.6, () => spent, 1, alive)
  spent = 0.55; first!()   // the first answer cost nearly all it had set aside: 0.55 + 0.6 no longer fits
  assert.equal(await second, null)
})

test('a large question is not overtaken for ever: questions arriving after it wait behind it', async () => {
  const room = new SearchRoom()
  let spent = 0
  const order: string[] = []
  const small = async (name: string) => { const back = await room.take(0.3, () => spent, 1, alive); order.push(name); return back }
  const a = await small('a'), b = await small('b')   // 0.6 out
  const large = room.take(0.7, () => spent, 1, alive).then(back => { order.push('large'); return back })
  await tick(5)
  // each of these would fit beside a and b on its own (0.9), and a stream of them would keep the large one out for good
  const c = small('c'), d = small('d')
  await tick(120)
  assert.deepEqual(order, ['a', 'b'], 'nothing overtakes the question that was waiting first')
  spent = 0.01; a!(); await tick(5)
  assert.deepEqual(order, ['a', 'b'], 'still 0.3 out: 0.01 + 0.3 + 0.7 does not fit')
  spent = 0.02; b!()
  const largeBack = await large
  assert.equal(typeof largeBack, 'function')
  assert.deepEqual(order.slice(0, 3), ['a', 'b', 'large'], 'the large question went out after exactly the two answers it was waiting for')
  spent = 0.05; largeBack!()
  assert.equal(typeof await c, 'function'); assert.equal(typeof await d, 'function')
})

test('a question that stops being wanted while it waits leaves the queue and holds nobody up', async () => {
  const room = new SearchRoom()
  const first = await room.take(0.6, () => 0, 1, alive)
  let cancelled = false
  const waiting = room.take(0.6, () => 0, 1, () => { if (cancelled) throw new Error('stopped') })
  const behind = room.take(0.3, () => 0, 1, alive)
  await tick(5)
  cancelled = true
  await assert.rejects(waiting, /stopped/)
  assert.equal(typeof await behind, 'function', 'the one behind it is let out: 0.6 + 0.3 fits')
  first!()
})

// The plan is two questions asked at once, and each waits at a barrier until the other has set its money aside (or been refused).
// With room for the plan question but not for both at once, the second waited for the first to come back while the first waited
// at the barrier for the second: neither moved. The second now opens the barrier before it waits.
test('the two questions of the plan with room for one at a time: both are asked, one after the other, and the search goes on', async () => {
  const real = globalThis.fetch
  const w = world({ companies: 3, usage: () => costing(0.001) })
  globalThis.fetch = w.fetch
  const stuck = new AbortController(), timer = setTimeout(() => stuck.abort(new Error('the search did not move for three seconds')), 3000)
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 0.15, readPage: w.readPage, signal: stuck.signal }))
    assert.equal(stuck.signal.aborted, false, 'the search finished by itself')
    assert.deepEqual(w.calls.slice(0, 2).map(c => c.kind).sort(), ['buyer_company_plan', 'buyer_venues'], 'both questions of the plan were asked')
    assert.equal(w.flight.peak, 1, 'never two at once: there was room for one')
    assert.equal(r.stop, 'end_turn', `ended as a failure: ${r.note}`)
    assert.ok(w.calls.some(c => c.kind === 'buyer_candidates'), 'the search went on to look for companies')
    assert.ok(r.usd <= 0.15)
  } finally { clearTimeout(timer); globalThis.fetch = real }
})
