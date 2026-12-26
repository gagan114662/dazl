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

test('#1601: workspace and landing share the warm palette without workspace selectors restyling public pages', () => {
  const shell = /^\.app-ui\.app-shell \{([^}]+)\}/m.exec(rules)?.[1]
  assert.ok(shell, 'palette stays scoped to the signed-in shell')
  const declarations = new Map([...shell.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value]))
  for (const [name, token] of [['canvas', 'canvas'], ['panel', 'surface'], ['ink', 'ink'], ['ink-2', 'muted'], ['line', 'line'], ['rust', 'accent']]) {
    assert.equal(declarations.get(`--${name}`), `var(--color-dazl-${token})`, `${name} follows the shared ${token} token`)
  }
  assert.equal(read('app/app/layout.tsx').split('dazl<span aria-hidden="true">✳</span>').length, 3)
  assert.ok(read('app/page.tsx').includes('/stories/crossing.webp'))
  assert.doesNotMatch(rules, /\.search-home [^{]*\{[^}]*url\(/)
  assert.match(rules, /\.search-home \.search-offer > span \{[^}]*text-overflow: ellipsis/)
  assert.doesNotMatch(rules, /\.front-landing/)
})

test('sidebar has visible selection, spacious targets and keyboard focus', () => {
  assert.match(rules, /\.app-ui\.app-shell > aside nav a \{ min-height: 44px;/)
  assert.match(rules, /nav a\[aria-current="page"\] \{ background: var\(--pink-bg\); color: var\(--rust\);/)
  assert.match(rules, /--pink-bg: var\(--color-dazl-wash\);/)
  assert.match(rules, /\.app-ui\.app-shell :is\(a, button, summary, \.field\):focus-visible/)
  assert.match(rules, /\.card \.card \{ border: 0; border-top: 1px solid var\(--line\); border-radius: 0;/)
  assert.match(read('app/globals.css'), /@import "\.\/signed-in-polish\.css";\n@import "\.\/app-linear\.css";/)
})

test('public pages take their look from the shared tokens (#1601)', () => {
  const tokens = read('app/design-tokens.css')
  for (const [name, value] of [['canvas', '#fffff9'], ['ink', '#241e20'], ['line', '#e4e4de'], ['surface', '#ffffff']]) assert.match(tokens, new RegExp('--color-dazl-' + name + ':\\s*' + value))
})
