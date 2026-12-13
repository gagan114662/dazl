// The signed-in app's look (owner decision 2026-12-12): quiet like a list tool. One sans face in three sizes, white with
// two greys and one hairline, ONE accent, small corners, no shadows, a 220px sidebar with 30px rows. The home page keeps
// its own look; only the signed-in shell changes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const css = read('app/app-linear.css')
const rules = css.replace(/\/\*[\s\S]*?\*\//g, '')

test('type: one sans face and exactly three sizes (12, 13, 15)', () => {
  const sizes = [...new Set([...rules.matchAll(/font-size:\s*([^;]+);/g)].map(m => m[1].trim()))].sort()
  assert.deepEqual(sizes, ['12px', '13px', '15px'])
  assert.doesNotMatch(rules, /font-dazl-display|serif/i, 'no serif title face in the app')
  assert.match(rules, /\.app-ui\.app-shell :is\(h1, \.text-lg, \.text-xl, \.text-2xl, \.text-3xl, \.text-4xl\) \{\s*font-family: var\(--font-dazl-body\); font-size: 15px; line-height: 22px; font-weight: 600;/)
  // every size class the screens use is mapped, so none keeps a fourth size
  for (const cls of ['.text-xs', '.text-sm', '.text-base', '.text-lg', '.text-xl', '.text-2xl', '.text-3xl', '.text-4xl', '.text-\\[10px\\]', '.text-\\[11px\\]', '.text-\\[15px\\]']) assert.ok(rules.includes(cls), cls)
  assert.doesNotMatch(read('app/signed-in-polish.css'), /font-dazl-display/)
})

test('colour: white, two greys, one hairline, one accent, no tints', () => {
  const colours = [...new Set([...rules.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(m => m[0].toLowerCase()))].sort()
  // white, the two text greys, the hairline, the field line, and three near-white greys for hover and the current row
  assert.deepEqual(colours, ['#1a1a1a', '#333333', '#6b6b6b', '#cfcfcf', '#e6e6e6', '#f2f2f2', '#f7f7f7', '#ffffff'])
  assert.match(rules, /--ink: #1a1a1a; --ink-2: #6b6b6b; --ink-3: #6b6b6b;/)
  assert.match(rules, /--line: #e6e6e6;/)
  assert.match(rules, /--accent: var\(--color-dazl-accent\);/)
  // the old cream, peach, mint and pink tints all resolve to grey
  for (const tint of ['--pink-bg', '--lav-bg', '--mint-bg', '--peach-bg']) assert.match(rules, new RegExp(tint + ': #f2f2f2;'))
})

test('shape and nav: small corners, no shadows, a 220px sidebar with 30px rows and a subtle grey current row', () => {
  assert.match(rules, /\.app-ui\.app-shell :is\(\.card, \.row-box\) \{ border: 1px solid var\(--line\); border-radius: 6px; background: var\(--canvas\); box-shadow: none; \}/)
  assert.match(rules, /\.app-ui\.app-shell \.card \.card \{ border: 0; border-top: 1px solid var\(--line\); border-radius: 0; \}/, 'no box inside a box')
  assert.match(rules, /\.app-ui\.app-shell > aside \{ width: 220px;/)
  assert.match(rules, /\.app-ui\.app-shell > aside nav a \{ height: 30px;/)
  assert.match(rules, /\.app-ui\.app-shell > aside nav a\[aria-current="page"\] \{ background: var\(--soft\); color: var\(--ink\); font-weight: 500; \}/)
  assert.match(read('app/globals.css'), /@import "\.\/signed-in-polish\.css";\n@import "\.\/app-linear\.css";/)
})

test('the home page keeps its own look: its tokens are untouched', () => {
  const tokens = read('app/design-tokens.css')
  for (const [name, value] of [['canvas', '#fdfcf4'], ['ink', '#221d1a'], ['line', '#ddd7cc'], ['surface', '#ffffff']]) assert.match(tokens, new RegExp('--color-dazl-' + name + ':\\s*' + value))
})
