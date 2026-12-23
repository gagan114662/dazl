import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const css = read('app/app-linear.css')
const rules = css.replace(/\/\*[\s\S]*?\*\//g, '')

test('signed-in headings and body text follow the landing hierarchy', () => {
  assert.match(rules, /\.app-ui\.app-shell h1 \{[^}]*font-family: var\(--font-dazl-display\);[^}]*font-size: clamp\(34px, 3\.9vw, 52px\)/)
  assert.match(rules, /font: 15px\/1\.5 var\(--font-dazl-body\)/)
  assert.match(rules, /\.app-ui\.app-shell \.text-sm \{ font-size: 14px;/)
  assert.match(rules, /#app-search-heading span \{ color: var\(--rust\);/)
  assert.match(rules, /\.search-home #app-search-heading \{ font-size: clamp\(38px, 4vw, 54px\)/)
  assert.match(rules, /\.search-home \.search-composer:focus-within \{ border-color: var\(--rust\)/)
})

test('workspace uses the landing brand and warm palette without restyling public pages (which follow the tokens)', () => {
  const landing = read('app/landing.css')
  for (const color of ['#211d1a', '#544f48', '#dedad2', '#b83610', '#fcfbf7']) {
    assert.ok(rules.includes(color), color)
    assert.ok(!landing.includes(color), 'public landing uses the tokens, not ' + color)
  }
  assert.equal(read('app/app/layout.tsx').split('dazl<span aria-hidden="true">✳</span>').length, 3)
  assert.ok(read('app/page.tsx').includes('/stories/crossing.webp'))
  assert.doesNotMatch(rules, /\.search-home [^{]*\{[^}]*url\(/)
  assert.match(rules, /\.search-home \.search-offer > span \{[^}]*text-overflow: ellipsis/)
  assert.doesNotMatch(rules, /\.front-landing/)
})

test('sidebar has visible selection, spacious targets and keyboard focus', () => {
  assert.match(rules, /\.app-ui\.app-shell > aside nav a \{ min-height: 44px;/)
  assert.match(rules, /nav a\[aria-current="page"\] \{ background: #f7e5da; color: #9f310f;/)
  assert.match(rules, /\.app-ui\.app-shell :is\(a, button, summary, \.field\):focus-visible/)
  assert.match(rules, /\.card \.card \{ border: 0; border-top: 1px solid var\(--line\); border-radius: 0;/)
  assert.match(read('app/globals.css'), /@import "\.\/signed-in-polish\.css";\n@import "\.\/app-linear\.css";/)
})

test('public pages take their look from the shared tokens (#1601)', () => {
  const tokens = read('app/design-tokens.css')
  for (const [name, value] of [['canvas', '#fffff9'], ['ink', '#241e20'], ['line', '#e4e4de'], ['surface', '#ffffff']]) assert.match(tokens, new RegExp('--color-dazl-' + name + ':\\s*' + value))
})
