import test from 'node:test'
import assert from 'node:assert/strict'
import { emailsInHtml } from '../lib/scan/emails-in-html.ts'

test('the addresses a page shows: mailto targets and addresses in its visible text, each once', () => {
  const html = `<html><body><p>Write to <a href="mailto:Dana.Ruiz@buyer.example?subject=Hello">Dana</a> or office@buyer.example.</p>
    <a href="mailto:sam%40buyer.example">Sam</a><span>info&#64;buyer&#46;example</span><p>office@buyer.example again</p>
    <a href='mailto:a@buyer.example,b@buyer.example'>both</a><img src="logo@2x.png"><p>not an address: @handle, name@, @buyer.example, x@y</p></body></html>`
  assert.deepEqual(emailsInHtml(html), ['Dana.Ruiz@buyer.example', 'sam@buyer.example', 'a@buyer.example', 'b@buyer.example', 'office@buyer.example', 'info@buyer.example'])
  assert.deepEqual(emailsInHtml(''), []); assert.deepEqual(emailsInHtml(null), []); assert.deepEqual(emailsInHtml('<p>No address here.</p>'), [])
})

test('for ordinary pages it finds what the parser it replaces found', async () => {
  const { social } = await import('@crawlee/utils')
  for (const html of [
    '<p>Contact: jordan.fixture@practice.example, 905-555-0142</p><a href="mailto:hello@practice.example">Email us</a>',
    '<footer><a href="mailto:Sales@Shop.example?subject=Quote">sales</a> | accounts@shop.example | https://shop.example/a@b</footer>',
    '<div><p>first.last+tag@sub.domain.example</p><p>UPPER@EXAMPLE.ORG.</p></div>',
  ]) {
    const ours = new Set(emailsInHtml(html).map(e => e.toLowerCase())), theirs = [...new Set(social.parseHandlesFromHtml(html).emails.map((e: string) => e.toLowerCase()))]
    for (const e of theirs) assert.ok(ours.has(e), `${e} missing from ${html}`)
    // the one difference: a mailto link with a subject, which the old parser dropped and the crawl had to rewrite first
    assert.deepEqual([...ours].filter(e => !theirs.includes(e)).filter(e => e !== 'sales@shop.example'), [], html)
  }
})

// The page shape that froze the app (lib/scan/emails-in-html.ts): many small elements. The old parser took 36 seconds on 20,000 rows,
// and its time grew faster than the page: 8,000 rows took nearly six times as long as 4,000. A reader whose time grows with the page
// and nothing else takes about 16 times as long on a page 16 times larger; the limit is 64 times, a quarter of the 256 times a reader
// growing with the square of the page would take. Both sizes are timed side by side in CPU time, which leaves out time spent waiting
// for a processor, so a slow or busy runner slows both alike. CPU time also counts the engine's garbage-collection and compiler
// threads, whose share grows under load (one loaded run added 30 ms to a 5 ms read), so each size is read until the large pages have
// taken 100 ms, and the fastest of three runs counts. The main thread's own clock leaves those threads out, but on Linux it moves only
// at scheduler ticks and read 0 ms for a half-millisecond read. Every read is of a fresh page because the engine flattens a built-up
// string on its first read and keeps the result. A large page must also take under five seconds of CPU, ten times the half second the
// slowest sample takes on one quiet core of a small Linux server, so a reader that is slower at every size fails.
const cpuMs = (run: () => void) => { const start = process.cpuUsage(); run(); const used = process.cpuUsage(start); return (used.user + used.system) / 1000 }
test('reading a page of twenty thousand small rows, or long unbroken runs of characters, takes time in proportion to its size and under five seconds', () => {
  const rowsOf = (n: number) => { let rows = ''; for (let i = 0; i < n; i++) rows += `<div class="row"><span>Item ${i}</span><a href="/p/${i}">link ${i}</a></div>`; return `<html><body>${rows}<p>last@buyer.example</p></body></html>` }
  const shapes: [(n: number) => string, number][] = [[rowsOf, 20_000], [n => '<p>' + 'a'.repeat(n) + '</p>', 1_400_000], [n => '<p>' + 'ab.'.repeat(n) + '</p>', 450_000], [n => '<p>' + 'a@'.repeat(n) + '</p>', 600_000], [n => '<' + 'x'.repeat(n), 1_400_000], [n => 'mailto:'.repeat(n), 180_000]]
  for (const [page, n] of shapes) {
    let smallMs = Infinity, largeMs = Infinity, found = 0, label = ''
    for (let run = 0; run < 3; run++) {
      let largeTotal = 0, smallTotal = 0, reads = 0
      while (largeTotal < 100) { const large = page(n); largeTotal += cpuMs(() => { found = emailsInHtml(large).length }); reads++; label = `${large.slice(0, 20)}…` }
      for (let i = 0; i < reads; i++) { const small = page(n / 16); smallTotal += cpuMs(() => emailsInHtml(small)) }
      largeMs = Math.min(largeMs, largeTotal / reads); smallMs = Math.min(smallMs, smallTotal / reads)
    }
    assert.ok(largeMs < 64 * smallMs, `${label} took ${largeMs.toFixed(1)} ms of CPU, ${Math.round(largeMs / smallMs)} times the ${smallMs.toFixed(1)} ms for a page a sixteenth its size`)
    assert.ok(largeMs < 5000, `${label} took ${largeMs.toFixed(1)} ms of CPU`)
    assert.ok(found <= 200, label)
  }
  assert.deepEqual(emailsInHtml(rowsOf(20_000)), ['last@buyer.example'])
})

test('nothing in the app calls the parser that froze it', async () => {
  const { readFileSync } = await import('node:fs')
  for (const f of ['../lib/connectors/sitecrawl.ts', '../lib/scan/fetch-page.ts']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /parseHandlesFromHtml\(/, f)
})
