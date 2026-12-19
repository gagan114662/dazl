// #1601: the Leads page's search line, RENDERED from the component files the page mounts
// (react-dom/server) and read as HTML. Runs under test/helpers/app-tsx-loader.mjs (node --test cannot strip .tsx).
// Not a browser: opening the disclosure is the browser's own <details> behaviour and is not exercised here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SearchLine } from '../../app/app/leads/search-line.tsx'

const render = (query: string, profile?: Record<string, unknown>) => renderToStaticMarkup(h(SearchLine, { query, profile }))
const decode = (s: string) => s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const line = (html: string) => decode(/<p data-testid="result-audience"[^>]*><span>Search<\/span>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? '').replace(/<!-- -->/g, '').trim()
const fullText = (html: string) => { const m = /<details data-testid="result-audience-full"[^>]*><summary[^>]*>([^<]*)<\/summary><p[^>]*>([\s\S]*?)<\/p><\/details>/.exec(html); return m ? { summary: m[1], text: decode(m[2]) } : null }

test('a short search is shown as written, with nothing to expand', () => {
  const html = render('Find dentists in Ohio: hiring now')
  assert.equal(line(html), 'Find dentists in Ohio: hiring now')
  assert.equal(fullText(html), null)
  assert.doesNotMatch(html, /<details/)
})

test('a long search is one cut line; a closed, keyboard-operable disclosure holds exactly the saved text', () => {
  const saved = 'Founders & operations leads at independent veterinary clinics with two to five locations that announced a new site, a new practice manager or a move to new booking software in the last ninety days,\nanywhere in the north of England or southern Scotland'
  const html = render(saved)
  assert.ok(line(html).endsWith('…') && line(html).length <= 141)
  assert.deepEqual(fullText(html), { summary: 'Show full search', text: saved })
  assert.doesNotMatch(html, /<details[^>]*\sopen/, 'closed until the person opens it')
  assert.match(html, /<details[^>]*><summary/, 'a native disclosure: focusable, toggled by Enter or Space, announced with its state')
})

test('the reviewed filters are under the disclosure, not on the line; a blank search renders nothing', () => {
  const saved = 'Owners of small accounting firms in Leeds. Signs to look for: hiring a bookkeeper. Skip: franchises'
  const html = render(saved)
  assert.equal(line(html), 'Owners of small accounting firms in Leeds')
  assert.equal(fullText(html)?.text, saved)
  assert.equal(render('   '), '')
})
