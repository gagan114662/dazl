import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const tokens = () => read('../app/design-tokens.css')
const value = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1].trim()

function luminance(hex: string) {
  const rgb = hex.slice(1).match(/../g)
  assert.ok(rgb && rgb.length === 3)
  const [red, green, blue] = rgb.map(pair => {
    const channel = Number.parseInt(pair, 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(first: string, second: string) {
  const a = luminance(first), b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

// The written spec of #1601: warm off-white, warm near-black, a grotesk for headings.
test('#1601: public pages use the spec colours and self-hosted grotesk headings', () => {
  const css = tokens()
  assert.equal(value(css, 'color-dazl-canvas'), '#fffff9')
  assert.equal(value(css, 'color-dazl-ink'), '#241e20')
  const layout = read('../app/layout.tsx')
  assert.ok(layout.includes("FIRST_PAINT = { backgroundColor: '#fffff9', color: '#241e20' }"))
  for (const family of ['Dazl Display', 'Dazl Sans']) {
    const url = read('../app/globals.css').match(new RegExp('font-family: "' + family + '"; src: url\\("/fonts/([^"]+)"'))?.[1]
    assert.ok(url, family + ' is loaded from this app')
    const hash = createHash('sha256').update(readFileSync(new URL('../public/fonts/' + url, import.meta.url))).digest('hex')
    assert.equal(url.split('.')[1], hash.slice(0, 8), url + ' carries its own hash (cached for a year)')
    assert.ok(layout.includes('href="/fonts/' + url + '"'), url + ' is preloaded')
  }
  for (const licence of ['InterTight-OFL.txt', 'Inter-LICENSE.txt']) assert.match(read('../public/fonts/' + licence), /SIL Open Font License/i)
})

test('#1601: the app loads a shared Tailwind theme and exposes its fonts through it', () => {
  assert.match(read('../app/globals.css'), /@import "\.\/design-tokens\.css";/)
  const css = tokens()
  assert.match(css, /@theme static\s*\{/)
  assert.equal(value(css, 'text-dazl-feature--font-weight'), '400')
  assert.equal(value(css, 'container-dazl-page'), '77.5rem')
  assert.match(value(css, 'font-dazl-body') ?? '', /^"Dazl Sans",/)
  assert.match(value(css, 'font-dazl-display') ?? '', /^"Dazl Display",/)
  const globals = read('../app/globals.css')
  assert.match(globals, /\nbody \{ font-family: var\(--font-dazl-body\);/)
  assert.doesNotMatch(read('../app/layout.tsx'), /next\/font/)
})

test('#1601: body, accent text, and status token pairs meet WCAG AA contrast', () => {
  const css = tokens()
  for (const [ink, background] of [
    ['ink', 'canvas'], ['secondary', 'canvas'], ['secondary', 'surface'],
    ['muted', 'canvas'], ['muted', 'surface'], ['ready', 'ready-tint'],
    ['accent-text', 'canvas'], ['surface', 'action'], ['held', 'held-tint'], ['blocked', 'blocked-tint'],
    // qa#46: the home page's pairs as this app uses them: text and muted text on the canvas, on a card, on a field
    // (canvas inside a card), on a notice and on the wash; white on the primary button and its hover; the accent
    ['ink', 'surface'], ['ink', 'notice'], ['ink', 'wash'], ['muted', 'notice'], ['muted', 'wash'],
    ['surface', 'ink'], ['surface', 'ink-hover'], ['accent', 'canvas'], ['accent', 'surface'], ['accent', 'wash'],
    ['alert', 'canvas'], ['alert', 'surface'], ['canvas', 'dark'],
  ]) {
    const foreground = value(css, `color-dazl-${ink}`)
    const surface = value(css, `color-dazl-${background}`)
    assert.ok(foreground && surface, `${ink} and ${background} tokens exist`)
    assert.ok(contrast(foreground, surface) >= 4.5, `${ink} on ${background} meets 4.5:1 (is ${contrast(foreground, surface).toFixed(2)})`)
  }
})

test('qa#46: the focus ring and the borders that mark a control meet 3:1 against what is around them', () => {
  const css = tokens()
  const pair = (a: string, b: string) => contrast(value(css, `color-dazl-${a}`) ?? '', value(css, `color-dazl-${b}`) ?? '')
  assert.ok(pair('accent', 'canvas') >= 3, 'focus ring on the canvas')
  assert.ok(pair('accent', 'surface') >= 3, 'focus ring on a card')
  assert.ok(pair('ink', 'canvas') >= 3, 'outlined button border')
  assert.ok(pair('line-strong', 'canvas') >= 3, 'field border against the field (canvas) and the page')
  assert.ok(pair('line-strong', 'surface') >= 3, 'field border against a card')
})
