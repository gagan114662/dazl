// The list of a search's companies (lib/search/company-agent/work-list.ts) and the scheduler that reads and writes it
// (scheduler.ts). The research itself is a function here: these tests are about who researches what, and what becomes of
// a company nobody finished.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryWorkList, type CompanyWorkList } from '../lib/search/company-agent/work-list.ts'
import { startScheduler, type ResearchResult } from '../lib/search/company-agent/scheduler.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const found = (names: string[], priority: (name: string, i: number) => number = () => 0) => names.map((name, i) => ({ id: name.toLowerCase(), candidate: name, priority: priority(name, i) }))
const names = (n: number) => Array.from({ length: n }, (_, i) => `Company ${i}`)

test('the list hands each company to one caller only, the likeliest first, and takes a result only from the worker that holds it', async () => {
  const list = new MemoryWorkList<string, string>()
  assert.equal(await list.add(found(['Low', 'High', 'Mid', 'Also high'], name => (name.includes('igh') ? 5 : name === 'Mid' ? 2 : 0))), 4)
  assert.equal(await list.add(found(['HIGH', 'New'])), 1, 'a company already on the list is left as it is')
  const order: string[] = []
  for (;;) { const item = await list.claimNext(order.length % 2 ? 'b' : 'a', 60_000); if (!item) break; order.push(item.candidate) }
  assert.deepEqual(order, ['High', 'Also high', 'Mid', 'Low', 'New'], 'higher first; among equals, the one found first')
  assert.deepEqual(await list.counts(), { waiting: 0, running: 5, finished: 0, unfinished: 0 })
  assert.equal(await list.saveResult('high', 'b', 'stolen'), false, 'worker b does not hold it')
  assert.equal(await list.saveResult('high', 'a', 'record'), true)
  assert.equal(await list.saveResult('high', 'a', 'again'), false, 'finished once')
  assert.equal(await list.markUnfinished('mid', 'b', 'wrong worker'), false)
  assert.equal(await list.markUnfinished('mid', 'a', 'time ended', 'half a record'), true)
  assert.equal(await list.markUnfinished('new', null, 'never started'), false, 'it is running: only its worker may end it')
  const all = await list.list()
  assert.deepEqual(all.find(i => i.id === 'high'), { id: 'high', candidate: 'High', priority: 5, state: 'finished', worker: null, lease_until: null, attempts: 1, result: 'record', reason: null })
  assert.deepEqual([all.find(i => i.id === 'mid')!.state, all.find(i => i.id === 'mid')!.reason, all.find(i => i.id === 'mid')!.result], ['unfinished', 'time ended', 'half a record'])
  // what the caller is handed is a copy: changing it changes nothing on the list
  all.find(i => i.id === 'low')!.state = 'finished'
  assert.equal((await list.list()).find(i => i.id === 'low')!.state, 'running')
})

test('a company whose worker stopped is offered again once its hold has run out, and the stopped worker\'s late result is refused', async () => {
  let now = 1_000
  const list = new MemoryWorkList<string, string>(() => now)
  await list.add(found(['Only']))
  const first = await list.claimNext('worker that will be killed', 500)
  assert.equal(first?.attempts, 1)
  assert.equal(await list.claimNext('second worker', 500), null, 'held: nobody else gets it')
  now += 300
  assert.equal(await list.renew('only', 'worker that will be killed', 500), true, 'still alive: the hold is extended')
  now += 400
  assert.equal(await list.claimNext('second worker', 500), null, 'the renewal counts from when it was made')
  now += 200
  const again = await list.claimNext('second worker', 500)
  assert.deepEqual([again?.id, again?.worker, again?.attempts], ['only', 'second worker', 2])
  assert.equal(await list.renew('only', 'worker that will be killed', 500), false, 'the first worker learns it lost the company')
  assert.equal(await list.saveResult('only', 'worker that will be killed', 'late record'), false)
  assert.equal(await list.saveResult('only', 'second worker', 'the record'), true)
  assert.equal((await list.list())[0].result, 'the record')
})

test('two schedulers handed the same list never research one company twice, and between them research every company', async () => {
  const list: CompanyWorkList<string, string> = new MemoryWorkList<string, string>()
  await list.add(found(names(40)))
  const researched: Array<[string, string]> = [], inFlight = new Map<string, string>()
  const scheduler = (worker: string) => startScheduler<string, string>({
    list, worker, parallel: 4, deadline: Date.now() + 10_000, leaseMs: 5_000,
    research: async item => {
      assert.equal(inFlight.has(item.id), false, `${item.id} is being researched by ${inFlight.get(item.id)} and ${worker} at once`)
      inFlight.set(item.id, worker)
      await sleep(1 + (item.id.length * 7) % 5)
      inFlight.delete(item.id)
      researched.push([item.id, worker])
      return { result: `${item.candidate} by ${worker}`, complete: true }
    },
  })
  const a = scheduler('a'), b = scheduler('b')
  a.close(); b.close()
  const [sa, sb] = await Promise.all([a.done, b.done])
  assert.equal(researched.length, 40)
  assert.equal(new Set(researched.map(r => r[0])).size, 40, 'no company twice')
  assert.equal(sa.finished + sb.finished, 40)
  assert.ok(sa.finished > 0 && sb.finished > 0, `both took part: ${sa.finished} and ${sb.finished}`)
  const all = await list.list()
  assert.ok(all.every(i => i.state === 'finished' && i.attempts === 1 && i.result === `${i.candidate} by ${researched.find(r => r[0] === i.id)![1]}`))
})

test('a company left running by a scheduler that stopped is researched by the next one, and the stopped one\'s result never lands', async () => {
  const list = new MemoryWorkList<string, string>()
  await list.add(found(['Abandoned', 'Other']))
  // A scheduler whose process is killed mid-research: it claimed the company, and nothing of it runs any more.
  const killed = await list.claimNext('killed', 80)
  assert.equal(killed?.id, 'abandoned')
  const researched: string[] = []
  const survivor = startScheduler<string, string>({
    list, worker: 'survivor', parallel: 2, deadline: Date.now() + 5_000, leaseMs: 5_000, idleMs: 20,
    research: async item => { researched.push(item.id); await sleep(5); return { result: `${item.candidate} researched by the survivor`, complete: true } },
  })
  survivor.close()
  const summary = await survivor.done
  assert.deepEqual(researched, ['other', 'abandoned'], 'the abandoned company was offered again once its hold ran out')
  assert.equal(summary.finished, 2)
  assert.equal(await list.saveResult('abandoned', 'killed', 'a result from beyond'), false)
  const all = await list.list()
  assert.deepEqual(all.map(i => [i.id, i.state, i.attempts, i.result]), [['abandoned', 'finished', 2, 'Abandoned researched by the survivor'], ['other', 'finished', 1, 'Other researched by the survivor']])
})

test('a scheduler that lost its hold on a company stops that research and stores nothing for it', async () => {
  let now = 0
  const list = new MemoryWorkList<string, string>(() => now)
  await list.add(found(['Slow']))
  const settled: string[] = []
  let seen: AbortSignal | null = null
  const slow = startScheduler<string, string>({
    list, worker: 'slow', parallel: 1, deadline: Date.now() + 5_000, leaseMs: 100,
    research: async (item, hold) => {
      seen = hold.signal
      // Its hold runs out (it did not renew in time) and another worker takes the company.
      now += 200
      assert.equal((await list.claimNext('fast', 100))?.id, 'slow')
      assert.equal(await hold.renew(), false)
      assert.equal(hold.signal.aborted, true, 'its research is told to stop')
      return { result: 'the slow worker\'s record', complete: true }
    },
    settled: item => { settled.push(item.id) },
  })
  slow.close()
  // the fast worker finishes; only then is nothing left running anywhere
  setTimeout(() => { void list.saveResult('slow', 'fast', 'the fast worker\'s record') }, 30)
  const summary = await slow.done
  assert.ok(seen)
  assert.deepEqual([summary.finished, summary.lost], [0, 1])
  assert.deepEqual(settled, [], 'nothing is reported for a company that is no longer this scheduler\'s')
  assert.equal((await list.list())[0].result, 'the fast worker\'s record')
})

test('when the search\'s time is up, what finished is kept, what was running ends as its research says, and what never started is ended as not researched', async () => {
  const list = new MemoryWorkList<string, string>()
  await list.add(found(names(9), (_, i) => 9 - i))
  const deadline = Date.now() + 120
  const ended: Array<[string, boolean, string | null]> = []
  const s = startScheduler<string, string>({
    list, worker: 'w', parallel: 2, deadline, leaseMs: 5_000,
    research: async (item): Promise<ResearchResult<string>> => {
      // Each takes 50 ms; one still running when the time is up is cut short and says so, with what it had.
      for (let waited = 0; waited < 50; waited += 5) { if (Date.now() >= deadline) return { result: `${item.candidate}: half`, complete: false, why: 'time_ended' }; await sleep(5) }
      return { result: `${item.candidate}: whole`, complete: true }
    },
    settled: (item, out) => { ended.push([item.id, out.complete, out.why]) },
  })
  // companies keep arriving, some after the time is up
  s.wake()
  const summary = await s.done
  const all = await list.list()
  const finished = all.filter(i => i.state === 'finished'), unfinished = all.filter(i => i.state === 'unfinished')
  assert.equal(finished.length + unfinished.length, 9, 'every company has an end; none is left waiting or running')
  assert.ok(finished.length >= 2 && finished.length <= 5, `some finished inside the time: ${finished.length}`)
  assert.ok(finished.every(i => i.result === `${i.candidate}: whole`))
  // the likeliest were researched first
  assert.deepEqual(finished.map(i => i.id).sort(), names(finished.length).map(n => n.toLowerCase()).sort())
  const cut = unfinished.filter(i => i.reason === 'time_ended'), never = unfinished.filter(i => i.reason === 'search_time_ended')
  assert.equal(cut.length + never.length, unfinished.length)
  assert.ok(cut.every(i => i.result === `${i.candidate}: half` && i.attempts === 1), 'what a cut-short research had is kept with it')
  assert.ok(never.length >= 2 && never.every(i => i.result === null))
  assert.deepEqual([summary.finished, summary.unfinished, summary.not_started], [finished.length, cut.length, never.length])
  assert.equal(ended.length, 9, 'each is reported exactly once')
  assert.equal(new Set(ended.map(e => e[0])).size, 9)
  assert.ok(ended.filter(e => !e[1]).every(e => e[2] === 'time_ended' || e[2] === 'search_time_ended'))
})

test('one company whose research breaks is ended as not researched with the reason, and the others go on; a stop ends the rest with its reason', async () => {
  const list = new MemoryWorkList<string, string>()
  await list.add(found(['Fine one', 'Broken', 'Fine two']))
  const s = startScheduler<string, string>({
    list, worker: 'w', parallel: 1, deadline: Date.now() + 5_000, leaseMs: 5_000,
    research: async item => { if (item.id === 'broken') throw new TypeError('a page blew up'); return { result: 'ok', complete: true } },
  })
  s.close()
  assert.deepEqual(await s.done, { started: 3, finished: 2, unfinished: 1, lost: 0, not_started: 0, stopped: null })
  assert.deepEqual((await list.list()).map(i => [i.id, i.state, i.reason]), [['fine one', 'finished', null], ['broken', 'unfinished', 'research_failed: TypeError: a page blew up'], ['fine two', 'finished', null]])

  const limited = new MemoryWorkList<string, string>()
  await limited.add(found(names(5)))
  const l = startScheduler<string, string>({
    list: limited, worker: 'w', parallel: 1, deadline: Date.now() + 5_000, leaseMs: 5_000,
    research: async item => (item.id === 'company 1' ? { result: 'partial', complete: false, why: 'spend_limit', stop: 'spend_limit' } : { result: 'ok', complete: true }),
  })
  l.close()
  const summary = await l.done
  assert.deepEqual([summary.finished, summary.unfinished, summary.not_started, summary.stopped], [1, 1, 3, 'spend_limit'])
  assert.deepEqual((await limited.list()).map(i => [i.state, i.reason]), [['finished', null], ['unfinished', 'spend_limit'], ['unfinished', 'spend_limit'], ['unfinished', 'spend_limit'], ['unfinished', 'spend_limit']])
})

test('a search stopped from outside ends at once as a failure, and companies handed over late are still researched while it runs', async () => {
  const list = new MemoryWorkList<string, string>()
  const stop = new AbortController()
  const s = startScheduler<string, string>({
    list, worker: 'w', parallel: 2, deadline: Date.now() + 5_000, leaseMs: 5_000, signal: stop.signal,
    research: async (item, hold) => { await new Promise((_, reject) => hold.signal.addEventListener('abort', () => reject(hold.signal.reason))); return { result: item.id, complete: true } },
  })
  await list.add(found(['Late arrival']))
  s.wake()
  await sleep(20)
  assert.equal((await list.counts()).running, 1, 'a company put on the list after the scheduler began is picked up')
  stop.abort(new Error('the search was cancelled'))
  await assert.rejects(s.done, /the search was cancelled/)

  // ...also when nothing was running to bring the news
  const idle = new AbortController()
  const waiting = startScheduler<string, string>({ list: new MemoryWorkList<string, string>(), worker: 'w', parallel: 2, deadline: Date.now() + 60_000, leaseMs: 5_000, signal: idle.signal, research: async item => ({ result: item.id, complete: true }) })
  await sleep(10)
  const stoppedAt = Date.now()
  idle.abort(new Error('cancelled while idle'))
  await assert.rejects(waiting.done, /cancelled while idle/)
  assert.ok(Date.now() - stoppedAt < 500, 'at once, not at its next look')

  const late = new MemoryWorkList<string, string>()
  const done: string[] = []
  const open = startScheduler<string, string>({ list: late, worker: 'w', parallel: 2, deadline: Date.now() + 5_000, leaseMs: 5_000, research: async item => { done.push(item.id); return { result: 'ok', complete: true } } })
  await sleep(15)
  await late.add(found(['First']))
  open.wake()
  await sleep(15)
  await late.add(found(['Second']))
  open.wake()
  open.close()
  assert.equal((await open.done).finished, 2)
  assert.deepEqual(done, ['first', 'second'])
})
