import assert from 'node:assert/strict'
import test from 'node:test'
import {sourceBatch, sourceWindow} from '../lib/search/source-batch.ts'

const options = () => ({window:sourceWindow(false, {until:0}), size: 3, followup: false, singleTurn: false, answered: () => false })

test('a retry sees progress from another worker, within its own network limit', async () => {
  const queue = options()
  queue.window.deadline = Date.now() + 1000
  const delays: number[] = []
  const result = await sourceBatch(async ms => {
    delays.push(ms)
    if (delays.length === 1) {
      await sourceBatch(async () => Response.json({ sibling: true }), queue)
      return new Response(null, { status: 429 })
    }
    return Response.json({ ok: true })
  }, queue)
  assert.deepEqual(result, { data: { ok: true } })
  assert.ok(delays[0] <= 1000 && delays[1] > 1000 && delays[1] <= 60_000)
})

test('outages, cache retries and slow replies share a single budget', async t => {
  const prior = [process.env.HERMES_SEARCH_RETRY_MS, process.env.HERMES_SEARCH_BACKOFF_MS]
  t.after(() => {
    for (const [i, key] of ['HERMES_SEARCH_RETRY_MS', 'HERMES_SEARCH_BACKOFF_MS'].entries()) {
      if (prior[i] === undefined) delete process.env[key]
      else process.env[key] = prior[i]
    }
  })
  process.env.HERMES_SEARCH_RETRY_MS = process.env.HERMES_SEARCH_BACKOFF_MS = '1'
  const now = Date.now
  let spent = 0
  Date.now = () => now() + spent
  t.after(() => { Date.now = now })
  for (const [followup, expected] of [[false, 5], [true, 2]] as const) {
    spent = 0
    const waits: number[] = []
    const outcome = await sourceBatch(async ms => {
      waits.push(ms)
      if (waits.length % 2 === 0) {
        spent += ms
        throw new DOMException('Time expired', 'TimeoutError')
      }
      // A quick refusal uses only the time before the reply arrived.
      spent += 1000
      return new Response(null, {status: 503})
    }, {...options(), followup})
    assert.equal(waits.length, expected)
    assert.equal(outcome, followup ? 'timeout' : 503)
    assert.ok(spent <= (followup ? 60_000 : 100_000))
    assert.ok(waits.every(ms => ms > 0 && ms <= 60_000))
  }
  let attempts = 0
  const recovered = await sourceBatch(async () => ++attempts === 1
    ? new Response(null, {status: 503}) : Response.json({entries: []}), {...options(), followup:true})
  assert.equal(attempts, 2)
  assert.deepEqual(recovered, {data:{entries: []}})
})

test('a cooldown beyond the time remaining never causes an early retry', async () => {
  for (const status of [429,503]) {
    for (const value of ['300', new Date(Date.now()+300_000).toUTCString()]) {
      let attempts = 0
      const response = await sourceBatch(async () => {
        attempts++
        return new Response('unavailable', {status, headers:{'Retry-After':value}})
      }, options())
      assert.equal(attempts,1)
      assert.equal(response,status)
    }
  }
})

test('cancelled searches leave the recovery wait immediately', {timeout: 2000}, async () => {
  const stop = new AbortController()
  let attempts = 0
  await assert.rejects(sourceBatch(async () => {
    attempts++
    setTimeout(() => stop.abort(), 10)
    return new Response(null, {status:503})
  }, {...options(), signal: stop.signal}), {name:'AbortError'})
  assert.equal(attempts,1)
})

test('a personal turn is never resubmitted after losing the reply', async () => {
  let attempts = 0
  const outcome = await sourceBatch(async () => {
    attempts++
    throw new DOMException('Time expired', 'TimeoutError')
  }, {...options(), followup:true, singleTurn:true})
  assert.equal(outcome,'timeout')
  assert.equal(attempts,1)
})

test('an endpoint cooldown applies to the next group and to later company research', async () => {
  const queue = options()
  let attempts = 0
  const ask = async () => {
    attempts++
    return new Response(null,{status:429,headers:{'Retry-After':'300'}})
  }
  assert.equal(await sourceBatch(ask,queue),429)
  assert.equal(await sourceBatch(ask,queue),'cooldown')
  assert.equal(await sourceBatch(ask,{...queue, followup:true, window:sourceWindow(true, queue.window.cooldown)}),'cooldown')
  assert.equal(attempts,1)
  assert.equal(await sourceBatch(ask,options()),429,'separate searches have independent state')
})

test('a new group cannot restart the expired discovery window', async () => {
  const queue = options()
  queue.window.deadline = Date.now() - 1
  let attempts = 0
  assert.equal(await sourceBatch(async () => { attempts++; return Response.json({}) },queue),'timeout')
  assert.equal(attempts,0)
})

test('a public response interrupted after headers is retried within budget', async t => {
  const prior = process.env.HERMES_SEARCH_BACKOFF_MS
  t.after(() => {
    if (prior === undefined) delete process.env.HERMES_SEARCH_BACKOFF_MS
    else process.env.HERMES_SEARCH_BACKOFF_MS = prior
  })
  process.env.HERMES_SEARCH_BACKOFF_MS = '1'
  let attempts = 0
  const found = await sourceBatch(async () => ++attempts === 1
    ? new Response('{"results":[') : Response.json({results:[1]}), options())
  assert.deepEqual(found, {data:{results:[1]}})
  assert.equal(attempts,2)
})

test('a paced discovery group can finish after 50 seconds without resending all its queries', async () => {
  let attempts = 0
  const answer = await sourceBatch(async timeout => {
    attempts++
    if (timeout < 50_000) return new Response(null, {status:504})
    return Response.json({first:[],second:[],third:[]})
  }, options())
  assert.deepEqual(answer,{data:{first:[],second:[],third:[]}})
  assert.equal(attempts,1)
})

test('a fast refusal does not consume the full wait for a paced answer after recovery', async t => {
  const old = process.env.HERMES_SEARCH_RETRY_MS
  t.after(() => {
    if (old === undefined) delete process.env.HERMES_SEARCH_RETRY_MS
    else process.env.HERMES_SEARCH_RETRY_MS = old
  })
  process.env.HERMES_SEARCH_RETRY_MS='2'
  let attempts=0
  const answer=await sourceBatch(async timeout=>{
    attempts++
    if(attempts===1)return new Response(null,{status:503})
    return timeout>=50_000 ? Response.json({first:[]}) : new Response(null,{status:504})
  },options())
  assert.deepEqual(answer,{data:{first:[]}})
  assert.equal(attempts,2)
})
