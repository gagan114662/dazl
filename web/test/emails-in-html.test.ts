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

// The page shape that froze the app: many small elements. The old parser took 36 seconds on this; a page must take a moment.
test('a page of twenty thousand small rows is read in well under a second, and so are long unbroken runs of characters', () => {
  let rows = ''; for (let i = 0; i < 20000; i++) rows += `<div class="row"><span>Item ${i}</span><a href="/p/${i}">link ${i}</a></div>`
  const shapes = [`<html><body>${rows}<p>last@buyer.example</p></body></html>`, '<p>' + 'a'.repeat(1_400_000) + '</p>', '<p>' + 'ab.'.repeat(450_000) + '</p>', '<p>' + 'a@'.repeat(600_000) + '</p>', '<' + 'x'.repeat(1_400_000), 'mailto:'.repeat(180_000)]
  for (const html of shapes) { const t = Date.now(); const got = emailsInHtml(html); const ms = Date.now() - t; assert.ok(ms < 800, `${html.slice(0, 20)}… took ${ms} ms`); assert.ok(got.length <= 200) }
  assert.deepEqual(emailsInHtml(shapes[0]), ['last@buyer.example'])
})

test('nothing in the app calls the parser that froze it', async () => {
  const { readFileSync } = await import('node:fs')
  for (const f of ['../lib/connectors/sitecrawl.ts', '../lib/scan/fetch-page.ts']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /parseHandlesFromHtml\(/, f)
})
