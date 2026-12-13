// A company's research is a run of turns. When the service that answers keeps what earlier turns sent (several cache marks in
// one request), each turn's prompt is the one before it with the new result added at the end, and says where the earlier text
// ends: the provider then reads the earlier text back for a tenth of the price. Nothing the old prompt showed may be missing.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { researchBuyer, promptLedger, MAX_TURNS } from '../lib/search/buyer-research-agent.ts'
import { evidenceExcerpt } from '../lib/search/hermes-verify.ts'

const site = 'https://buyer.example'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const filler = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} paragraph ${i} describes the meeting rooms on floor ${i} and the reception desk beside them.`).join(' ')
const texts: Record<string, string> = {
  [site + '/']: 'Buyer Offices. ' + quote + ' ' + filler('home', 60),
  [site + '/team']: 'Buyer Offices team. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. ' + filler('team', 90),
  [site + '/news/opening']: 'Buyer Offices opened a second floor in March. ' + filler('news', 120),
  [site + '/blog/one']: 'Buyer Offices blog. ' + filler('blog one', 100),
  [site + '/blog/two']: 'Buyer Offices blog. ' + filler('blog two', 100),
  [site + '/blog/three']: 'Buyer Offices blog. ' + filler('blog three', 100),
  // a long page whose only role word sits in its last words: the short note of it and the long one pick different parts
  [site + '/long']: 'Buyer Offices long page. ' + Array.from({ length: 30 }, (_, i) => `Our director of floor ${i} wrote section ${i}. ` + filler('long ' + i, 6)).join(' ') + ' Site kept by the founder.',
}
const page = (url: string): SeenPage => ({ url, title: 'Buyer Offices ' + new URL(url).pathname, page_age: null, text: texts[url], navigation_links: [site + '/team', site + '/news/opening', site + '/long'] })
const hit = (url: string, n: number): SeenPage => ({ url, title: 'Result ' + n, search_title: 'Result ' + n, search_snippet: `Snippet ${n} about Buyer Offices in Oakville. ` + 'More words. '.repeat(40), text: null, page_age: null })
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: site + '/', proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: site + '/team', email: 'dana.ruiz@buyer.example', email_source_url: site + '/team', evidence_url: site + '/', evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const context = { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }
type Sent = { prompt: string; stable: number; marks: number[] | undefined }

// One scripted research, as the old prompt builds it (room absent) or with a record that grows (room given).
async function run(script: (turn: number, prompt: string) => unknown, room?: number, lead: CheckedLead = seed) {
  const sent: Sent[] = []
  const result = await researchBuyer(lead, context, {
    search: async queries => queries.flatMap((q, k) => Array.from({ length: 12 }, (_, i) => hit(`https://results.example/${encodeURIComponent(q)}/${i}`, k * 12 + i))),
    read: async url => (texts[url] ? page(url) : null), mx: async () => true, publish: () => {},
    ask: async (prompt, stable, marks) => { sent.push({ prompt, stable: stable ?? 0, marks }); return script(sent.length, prompt) },
    ...(room === undefined ? {} : { transcriptBytes: room }),
  })
  return { sent, result }
}
const steps = (turn: number): unknown => [
  { action: 'search', queries: ['Buyer Offices Oakville office manager', 'Buyer Offices team'] },
  { action: 'read', url: site + '/team' },
  { action: 'read', url: site + '/news/opening' },
  { action: 'finish', record: { ...record, evidence_quote: 'Words that are not on any page at all.' } },
  { action: 'read', url: site + '/long' },
  { action: 'mx', domain: 'buyer.example' },
  { action: 'finish', record },
][turn - 1]
const end = (s: Sent) => s.marks!.at(-1)!

test('each turn adds to the text of the turn before and says where the earlier text ends', async () => {
  const { sent, result } = await run(steps, 60_000)
  assert.equal(sent.length, 7)
  assert.equal(result.email, record.email); assert.equal(result.proof, 'confirmed')
  assert.equal(new Set(sent.map(s => s.prompt.slice(0, s.stable))).size, 1, 'the standing opening is the same every turn')
  assert.ok(sent.every(s => s.stable > 4000 && s.prompt.slice(s.stable).startsWith('BUYER: ')))
  // the first turn marks the end of what it sends before the counters; every later turn marks the end of the turn before and its own
  assert.equal(sent[0].marks!.length, 1)
  for (let n = 1; n < sent.length; n++) {
    const before = sent[n - 1], now = sent[n]
    assert.equal(now.marks!.length, 2, `turn ${n + 1} names two places`)
    assert.equal(now.marks![0], end(before), 'the first is where the turn before ended')
    assert.equal(now.prompt.slice(0, end(before)), before.prompt.slice(0, end(before)), `turn ${n + 1} starts with every character turn ${n} sent before its counters`)
    assert.ok(now.marks![1] > now.marks![0] && now.marks![0] > now.stable && now.marks![1] < now.prompt.length)
  }
  // what changes every turn comes last, after the last mark, and is nothing but the two counts
  for (const s of sent) assert.match(s.prompt.slice(end(s)), /^\nTURNS LEFT: \d+\nSEARCHES LEFT: \d+$/)
  assert.match(sent[0].prompt.slice(end(sent[0])), new RegExp(`^\\nTURNS LEFT: \\d+\\nSEARCHES LEFT: \\d+$`))
  // each step's result is added once, in the order the steps were taken, and the newest is the last
  const results = sent[6].prompt.split('\nTOOL/VALIDATION RESULT: ').slice(1)
  assert.equal(results.length, 6)
  assert.match(results[0], /^\{"search_results":/); assert.match(results[3], /^\{"error":"Not accepted yet/); assert.match(results[5], /^\{"domain":"buyer\.example","mx_present":true/)
  assert.match(sent[6].prompt, /\nALREADY DONE: \["search \[[^\n]* -> 24 results"\]\n/)
  assert.match(sent[6].prompt, /\nALREADY DONE: \["read https:\/\/buyer\.example\/team -> read"\]\n/)
})

test('without such a service nothing changes: the prompt is built as it always was and names no place', async () => {
  const old = await run(steps)
  assert.ok(old.sent.every(s => s.marks === undefined))
  assert.match(old.sent[1].prompt, /\nTURNS LEFT: \d+\nSEARCHES LEFT: \d+\nALREADY DONE: \[[^\n]*\]\nLAST TOOL\/VALIDATION RESULT: \{"search_results":/)
  // a room too small to hold even one old prompt is no room: the old prompt is used
  const small = await run(steps, 20_000)
  assert.deepEqual(small.sent.map(s => s.prompt), old.sent.map(s => s.prompt))
  assert.ok(small.sent.every(s => s.marks === undefined))
})

// Everything the old prompt shows on a turn is in the growing record on the same turn: every page it lists (address, title, and
// every part of the text it prints of it), every search result (address, title, snippet), every request already made, the latest
// result whole, and both counts.
test('nothing the old prompt showed is missing from the record that grows', async () => {
  const many = (turn: number): unknown => [
    { action: 'search', queries: ['Buyer Offices Oakville office manager', 'Buyer Offices team'] },
    { action: 'read', url: site + '/long' },
    { action: 'read', url: site + '/team' },
    { action: 'read', url: site + '/blog/one' },
    { action: 'read', url: site + '/blog/two' },
    { action: 'read', url: site + '/blog/three' },
    { action: 'read', url: 'https://results.example/unreadable' },
    { action: 'finish', record: { ...record, evidence_quote: 'Words that are not on any page at all.' } },
    { action: 'finish', record },
  ][turn - 1]
  const old = await run(many), grown = await run(many, 60_000)
  assert.equal(old.sent.length, grown.sent.length)
  const esc = (s: string) => JSON.stringify(s).slice(1, -1)
  let parts = 0, shorter = 0
  for (let n = 0; n < old.sent.length; n++) {
    const was = old.sent[n].prompt, now = grown.sent[n].prompt, where = `turn ${n + 1}`
    const ledger = JSON.parse(was.split('\nSOURCES READ OR OBSERVED: ')[1].split('\nTURNS LEFT: ')[0]) as { url: string; title: string | null; search_snippet?: string; text: string | null; navigation_links?: string[] }[]
    for (const entry of ledger) {
      assert.ok(now.includes(JSON.stringify(entry.url)), `${where}: ${entry.url} is listed`)
      if (entry.title) assert.ok(now.includes(esc(entry.title)), `${where}: the title of ${entry.url}`)
      if (entry.search_snippet) assert.ok(now.includes(esc(entry.search_snippet)), `${where}: the snippet of ${entry.url}`)
      for (const link of entry.navigation_links ?? []) assert.ok(now.includes(JSON.stringify(link)), `${where}: a link of ${entry.url}`)
      for (const part of (entry.text ?? '').split('\n[separate source excerpt]\n').filter(Boolean)) { parts++; assert.ok(now.includes(esc(part)), `${where}: a part of the text of ${entry.url} is missing: ${part.slice(0, 60)}`) }
      if (entry.text && Buffer.byteLength(entry.text) <= 700 && Buffer.byteLength(texts[entry.url] ?? '') > 700) shorter++
    }
    const done = JSON.parse(was.split('\nALREADY DONE: ')[1].split('\nLAST TOOL/VALIDATION RESULT: ')[0]) as string[]
    for (const item of done) assert.ok(now.includes(esc(item)), `${where}: ${item}`)
    const last = was.split('\nLAST TOOL/VALIDATION RESULT: ')[1].split('\nFINISH NOW: ')[0]
    if (last !== 'null') assert.ok(now.endsWith('\nTOOL/VALIDATION RESULT: ' + last + now.slice(end(grown.sent[n]))) || now.includes('\nTOOL/VALIDATION RESULT: ' + last + '\n'), `${where}: the latest result is printed whole`)
    assert.equal(/\nTURNS LEFT: \d+/.exec(now)![0], /\nTURNS LEFT: \d+/.exec(was)![0]); assert.equal(/\nSEARCHES LEFT: \d+/.exec(now)![0], /\nSEARCHES LEFT: \d+/.exec(was)![0])
  }
  assert.ok(parts > 40 && shorter > 0, 'the old prompt did shorten an older page to a note, and its parts were looked for')
  // the page whose short note and long note pick different parts: the part only the short note has is kept too
  const long = texts[site + '/long'], six = evidenceExcerpt(long, 6000), short = evidenceExcerpt(long, 600).split('\n[separate source excerpt]\n')
  assert.ok(short.some(part => !six.includes(part)), 'this page is one where a shorter note prints a part the longer one leaves out')
  assert.ok(short.every(part => grown.sent.at(-1)!.prompt.includes(esc(part))))
  // and the model is told so in the old prompt's own terms
  assert.match(grown.sent[0].prompt, /\nALREADY DONE: \[\]\n[^\n]*adds to[^\n]*SOURCES[^\n]*\nTURNS LEFT: /)
})

test('a forced last turn ends with the same instruction, and marks no place for a turn that will not come', async () => {
  const { sent } = await run((_turn, prompt) => (/FINISH NOW/.test(prompt) ? { action: 'finish', record } : { action: 'read', url: `${site}/p${_turn}` }), 60_000, { ...seed, proof: 'confirmed' } as CheckedLead)
  const last = sent.at(-1)!, before = sent.at(-2)!
  assert.match(last.prompt, /\nTURNS LEFT: 1\nSEARCHES LEFT: \d+\nFINISH NOW: research is ending\. Return action finish with the best record the sources above support/)
  assert.ok(last.prompt.endsWith('otherwise not_publicly_found).'))
  assert.deepEqual(last.marks, [end(before)], 'only where the turn before ended')
  assert.ok(sent.length <= MAX_TURNS + 1)
})

test('a record that has outgrown its room starts again from the state as the old prompt gives it, and grows from there', async () => {
  const reads = (turn: number): unknown => (turn <= 9 ? { action: 'read', url: [site + '/team', site + '/news/opening', site + '/blog/one', site + '/blog/two', site + '/blog/three', site + '/long', site + '/a', site + '/b', site + '/c'][turn - 1] } : { action: 'finish', record })
  const roomy = await run(reads, 60_000), tight = await run(reads, 33_000), old = await run(reads)
  assert.ok(roomy.sent.every(s => Buffer.byteLength(s.prompt) <= 60_000) && tight.sent.every(s => Buffer.byteLength(s.prompt) <= 33_000))
  assert.ok(roomy.sent.every((s, n) => n === 0 || s.marks!.length === 2), 'with room the record never starts again')
  const restarts = tight.sent.map((s, n) => (n > 0 && s.marks!.length === 1 ? n : -1)).filter(n => n >= 0)
  assert.ok(restarts.length >= 1, 'the tight room made the record start again')
  for (const n of restarts) {
    const now = tight.sent[n].prompt, was = old.sent[n].prompt
    // the restart is the old prompt's own text for this turn, in the growing record's order
    const sources = was.slice(was.indexOf('\nBUYER: ') + 1, was.indexOf('\nTURNS LEFT: '))
    assert.ok(now.includes(sources), 'the sources as the old prompt lists them now')
    assert.ok(now.includes(was.slice(was.indexOf('\nALREADY DONE: '), was.indexOf('\nLAST TOOL/VALIDATION RESULT: '))), 'everything already done')
    assert.ok(now.includes(was.slice(was.indexOf('\nLAST TOOL/VALIDATION RESULT: ') + 5)), 'and the latest result whole')
    // and the next turn adds to it
    if (tight.sent[n + 1]?.marks?.length === 2) assert.equal(tight.sent[n + 1].prompt.slice(0, end(tight.sent[n])), now.slice(0, end(tight.sent[n])))
  }
  assert.equal(tight.result.email, roomy.result.email); assert.equal(tight.result.proof, 'confirmed')
})

test('the list of pages is still built by the same rule', () => {
  const pages = [page(site + '/'), page(site + '/team')]
  assert.equal(promptLedger(pages, site + '/', [], null).length, 2)
})
