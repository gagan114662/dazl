// The links to single items that a fetched page carries (a news list's headlines, a blog roll's titles): the research follows one to
// the item's own page, where its day is. Only links the page itself prints, on its own website, with the words it shows for them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ITEM_LINKS_MAX, itemLinks } from '../lib/scan/fetch-page.ts'

const BASE = 'https://northfield.example/news/'
test('headline links on the same website are kept with their words, in page order, once each', () => {
  const html = `<nav><a href="/">Home</a><a href="/contact">Contact us</a></nav>
    <article><h2><a href="/news/a-second-warehouse/">Northfield opens a <b>second</b> warehouse</a></h2><a href="/news/a-second-warehouse/">Read more</a></article>
    <article><h2><a href='https://www.northfield.example/news/harvest-fair-2026'>We are sponsoring the harvest&nbsp;fair</a></h2></article>
    <a href="https://elsewhere.example/story/about-northfield-supply">A story about us in the press</a>
    <a href="mailto:hello@northfield.example">Write to the whole team today</a><a href="#top">Back to the top of this page</a>
    <a href="/files/autumn-newsletter-2026.pdf">Our autumn newsletter for customers</a><a href="http://northfield.example/news/old">An older page over plain http</a>`
  assert.deepEqual(itemLinks(html, BASE), [
    { url: 'https://northfield.example/news/a-second-warehouse/', text: 'Northfield opens a second warehouse' },
    { url: 'https://www.northfield.example/news/harvest-fair-2026', text: 'We are sponsoring the harvest fair' },
  ])
})

test('a link is an item only with three words or more; scripts, comments and hidden markup add none; the list is capped', () => {
  assert.deepEqual(itemLinks('<a href="/news/x">News</a><a href="/about-us">About us</a><script>document.write(\'<a href="/news/injected-by-script-here">Injected by a script</a>\')</script><!-- <a href="/news/in-a-comment">Left in a comment</a> -->', BASE), [])
  const many = Array.from({ length: ITEM_LINKS_MAX + 15 }, (_, i) => `<a href="/news/item-number-${i}/">Item number ${i} of the list</a>`).join('')
  const links = itemLinks(many, BASE)
  assert.equal(links.length, ITEM_LINKS_MAX)
  assert.equal(links[0].url, 'https://northfield.example/news/item-number-0/')
  assert.ok(itemLinks(`<a href="/news/long">${'word '.repeat(80)}</a>`, BASE)[0].text.length <= 160)
  assert.deepEqual(itemLinks('<a href="https://user:secret@northfield.example/news/with-a-login">A link that carries a login</a><a href="https://[not-a-host/news/x">Three words here</a>', BASE), [])
})
